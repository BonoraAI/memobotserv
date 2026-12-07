import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { GitHub } from '../src/github.js';
import { Memobot } from '../src/service.js';
import { FakeGitHub, settings } from './mock-github.js';

const responseCode = code => error => error.code === code;
const memoryArg = id => ({ kind: 'memory', id });
const defaultMemory = memoryArg('preferencia');
const create = (fixture, overrides = {}) => {
  const configured = { ...settings, ...overrides };
  return new Memobot(configured, new GitHub(configured, fixture.fetch));
};

test('stdio: carrega o launcher, anuncia e chama as quatro ferramentas', async t => {
  const client = new Client({ name: 'teste-ficticio', version: '1.0.0' });
  const root = fileURLToPath(new URL('..', import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', './test/mock-preload.js', 'src/index.js'],
    cwd: root,
    env: {
      MEMOBOT_GITHUB_REPO: settings.repository,
      MEMOBOT_GITHUB_REPO_ID: String(settings.repositoryId),
      MEMOBOT_AGENT_ID: settings.agentId,
      MEMOBOT_GITHUB_TOKEN: settings.token,
      MEMOBOT_ROLE: 'admin',
    },
    stderr: 'pipe',
  });
  t.after(() => client.close());
  let stderr = '';
  transport.stderr.on('data', data => { stderr += data; });
  await client.connect(transport);
  const list = await client.listTools();
  assert.deepEqual(list.tools.map(tool => tool.name).sort(),
    ['memobot_get', 'memobot_list', 'memobot_put', 'memobot_restore']);
  const seen = await client.callTool({ name: 'memobot_list', arguments: { kind: 'memory' } });
  assert.equal(seen.isError, undefined);
  const initial = await client.callTool({ name: 'memobot_get', arguments: defaultMemory });
  assert.equal(initial.structuredContent.revision, seen.structuredContent.items[0].revision);
  const write = await client.callTool({ name: 'memobot_put', arguments: {
    ...defaultMemory, content: 'Nova preferência fictícia.', expectedRevision: initial.structuredContent.revision,
  } });
  assert.equal(write.structuredContent.changed, true);
  const restore = await client.callTool({ name: 'memobot_restore', arguments: {
    sourceRevision: seen.structuredContent.head, expectedHead: write.structuredContent.head,
  } });
  assert.equal(restore.structuredContent.plan[0].action, 'update');
  const rejected = await client.callTool({ name: 'memobot_get', arguments: {
    ...defaultMemory, agentId: 'outro',
  } });
  assert.equal(rejected.isError, true);
  assert.equal(stderr, '');
});

test('o mesmo blob concorrente só confirma um escritor', async () => {
  const fixture = new FakeGitHub();
  const one = create(fixture);
  const two = create(fixture);
  const previous = await one.get(defaultMemory);
  const results = await Promise.allSettled([
    one.put({ ...defaultMemory, expectedRevision: previous.revision, content: 'Opção fictícia A' }),
    two.put({ ...defaultMemory, expectedRevision: previous.revision, content: 'Opção fictícia B' }),
  ]);
  const succeeded = results.find(result => result.status === 'fulfilled');
  const rejected = results.find(result => result.status === 'rejected');
  assert.ok(succeeded.value.changed);
  assert.equal(rejected.reason.code, 'REVISION_CONFLICT');
  assert.equal((await two.get(defaultMemory)).revision, succeeded.value.revision);
});

test('dois escritores concorrentes em documentos distintos preservam ambos', async () => {
  const fixture = new FakeGitHub();
  const one = create(fixture);
  const two = create(fixture);
  const paths = [memoryArg('primeiro'), memoryArg('segundo')];
  await Promise.all([
    one.put({ ...paths[0], expectedRevision: null, content: 'Primeiro documento fictício' }),
    two.put({ ...paths[1], expectedRevision: null, content: 'Segundo documento fictício' }),
  ]);
  assert.equal(fixture.mutationCalls, 3);
  const results = await Promise.all(paths.map(path => one.get(path)));
  assert.deepEqual(results.map(item => item.content), ['Primeiro documento fictício', 'Segundo documento fictício']);
});

test('edição e restauração abortam quando a prova do destino muda antes do commit', async () => {
  for (const { operation, metadata } of [
    { operation: 'put', metadata: { id: settings.repositoryId + 1 } },
    { operation: 'put', metadata: { private: false, visibility: 'public' } },
    { operation: 'restore', metadata: { owner: { login: 'transferred' } } },
    { operation: 'restore', metadata: { default_branch: 'changed' } },
  ]) {
    const fixture = new FakeGitHub();
    fixture.addExternalChanges({ 'agents/exemplo/memories/preferencia.md': 'Revisão fictícia posterior' });
    const head = fixture.head;
    let repositoryReads = 0;
    let posts = 0;
    const options = { ...settings, role: 'admin' };
    const github = new GitHub(options, async (url, request) => {
      const { pathname } = new URL(url);
      if (request.method === 'POST') posts += 1;
      const response = await fixture.fetch(url, request);
      if (pathname === '/repos/' + settings.repository && ++repositoryReads === 2) {
        return Response.json({ ...await response.json(), ...metadata });
      }
      return response;
    });
    const admin = new Memobot(options, github);
    const apply = operation === 'put'
      ? admin.put({ ...memoryArg('novo'), expectedRevision: null, content: 'Texto fictício' })
      : admin.restore({ sourceRevision: fixture.initial, expectedHead: head, apply: true });
    await assert.rejects(apply, responseCode('UNSAFE_REPOSITORY'));
    assert.equal(repositoryReads, 2);
    assert.equal(posts, 0);
    assert.equal(fixture.head, head);
  }
});

test('cada mutação recebe uma nova prova do destino imediatamente antes do POST', async () => {
  const fixture = new FakeGitHub();
  let previous;
  let writes = 0;
  const github = new GitHub(settings, async (url, request) => {
    const { pathname } = new URL(url);
    if (request.method === 'POST') {
      assert.equal(pathname, '/graphql');
      assert.deepEqual(previous, { pathname: '/repos/' + settings.repository, method: 'GET', cache: 'no-store' });
      writes += 1;
    }
    previous = { pathname, method: request.method, cache: request.cache };
    return fixture.fetch(url, request);
  });
  const agent = new Memobot(settings, github);
  for (const id of ['primeiro', 'segundo']) {
    await agent.put({ ...memoryArg(id), expectedRevision: null, content: 'Texto fictício' });
  }
  assert.equal(writes, 2);
});

test('resposta perdida depois de persistir é reconciliada com um único commit', async () => {
  const fixture = new FakeGitHub();
  const agent = create(fixture);
  fixture.loseNextResponse = true;
  const data = { ...memoryArg('novo'), expectedRevision: null, content: 'Texto fictício com acentuação' };
  const result = await agent.put(data);
  assert.equal(fixture.mutationCalls, 1);
  assert.equal(result.head, fixture.head);
  assert.equal((await create(fixture).get(data)).content, data.content);
});

test('conexão perdida antes de persistir retorna WRITE_UNKNOWN sem repetir escrita', async () => {
  const fixture = new FakeGitHub();
  let calls = 0;
  const github = new GitHub(settings, async (url, options) => {
    if (options.method === 'POST') {
      calls += 1;
      throw new Error('Conexão fictícia perdida');
    }
    return fixture.fetch(url, options);
  });
  const agent = new Memobot(settings, github);
  const data = { ...memoryArg('novo'), expectedRevision: null, content: 'Texto fictício' };
  await assert.rejects(agent.put(data), responseCode('WRITE_UNKNOWN'));
  assert.equal(calls, 1);
  assert.equal(fixture.head, fixture.initial);
});

test('reconciliação confirma o commit mesmo se outro escritor avançou o branch', async () => {
  const fixture = new FakeGitHub();
  fixture.loseNextResponse = true;
  const github = new GitHub(settings, async (url, options) => {
    try {
      return await fixture.fetch(url, options);
    } catch (error) {
      if (options.method !== 'POST') throw error;
      fixture.addExternalChanges({ 'agents/exemplo/memories/posterior.md': 'Alteração fictícia posterior' });
      throw error;
    }
  });
  const agent = new Memobot(settings, github);
  const result = await agent.put({ ...memoryArg('novo'), expectedRevision: null, content: 'Texto fictício' });
  assert.notEqual(result.head, fixture.head);
  assert.equal(fixture.commits.get(fixture.head).parents[0].sha, result.head);
  assert.equal(fixture.mutationCalls, 1);
});

test('prévia de restauração fica obsoleta com novo head, e aplicação válida é relida', async () => {
  const fixture = new FakeGitHub();
  const admin = create(fixture, { role: 'admin' });
  const before = await admin.get(defaultMemory);
  const update = await admin.put({ ...defaultMemory, expectedRevision: before.revision, content: 'Novo valor fictício' });
  const options = { sourceRevision: fixture.initial, expectedHead: update.head };
  const preview = await admin.restore(options);
  assert.deepEqual(preview.plan.map(item => item.action), ['update']);
  const novel = await admin.put({ ...memoryArg('temporaria'), expectedRevision: null, content: 'Memória fictícia temporária' });
  await assert.rejects(admin.restore({ ...options, apply: true }), responseCode('HEAD_CONFLICT'));
  const fresh = await admin.restore({ ...options, expectedHead: novel.head });
  assert.deepEqual(fresh.plan.map(item => item.action), ['update', 'delete']);
  const restored = await admin.restore({ ...options, expectedHead: novel.head, apply: true });
  assert.equal(restored.applied, true);
  assert.notEqual(restored.head, fixture.initial);
  assert.equal(fixture.commits.get(restored.head).parents[0].sha, novel.head);
  assert.equal((await create(fixture).get(defaultMemory)).content, before.content);
  await assert.rejects(admin.get(memoryArg('temporaria')), responseCode('NOT_FOUND'));
  assert.ok(fixture.commits.get(restored.head).files['agents/outro/memories/privado.md']);
  assert.ok(fixture.commits.get(restored.head).files['.github/fora.md']);
});

test('configuração geral tem restauração explícita e separada', async () => {
  const fixture = new FakeGitHub();
  const admin = create(fixture, { role: 'admin' });
  const snapshot = await admin.get({ kind: 'config' });
  const modified = await admin.put({ kind: 'config', expectedRevision: snapshot.revision,
    content: '{"schemaVersion":1,"defaults":{"demo":true}}' });
  const common = { sourceRevision: fixture.initial, expectedHead: modified.head };
  assert.deepEqual((await admin.restore(common)).plan, []);
  assert.equal((await admin.restore({ ...common, scope: 'config' })).plan[0].kind, 'config');
  await admin.restore({ ...common, scope: 'config', apply: true });
  assert.equal((await create(fixture).get({ kind: 'config' })).content, snapshot.content);
});

test('papéis, escopo, validação de conteúdo e estado privado falham fechados', async () => {
  const fixture = new FakeGitHub();
  const admin = create(fixture, { role: 'admin' });
  const agent = create(fixture);
  const reader = create(fixture, { role: 'read-only' });
  await assert.rejects(agent.get(memoryArg('../outro')), responseCode('INVALID_ID'));
  await assert.rejects(agent.get(memoryArg('privado')), responseCode('NOT_FOUND'));
  await assert.rejects(agent.put({ kind: 'instructions', content: 'Texto fictício', expectedRevision: null }), responseCode('FORBIDDEN'));
  await assert.rejects(reader.put({ ...defaultMemory, content: 'Texto fictício', expectedRevision: null }), responseCode('FORBIDDEN'));
  await assert.rejects(agent.restore({ expectedHead: fixture.initial, sourceRevision: fixture.initial }), responseCode('FORBIDDEN'));
  await assert.rejects(admin.put({ kind: 'profile', content: '{"schemaVersion":1,"id":"outro","name":"Demo"}', expectedRevision: null }),
    responseCode('INVALID_CONTENT'));
  await assert.rejects(agent.put({ ...defaultMemory, content: ['api_key', 'example-only'].join('='), expectedRevision: null }), responseCode('SENSITIVE_CONTENT'));
  fixture.private = false;
  await assert.rejects(admin.get(defaultMemory), responseCode('UNSAFE_REPOSITORY'));
  assert.equal(fixture.mutationCalls, 0);
});

test('revisões fora do branch e objetos Git incompatíveis são rejeitados', async () => {
  const fixture = new FakeGitHub();
  const agent = create(fixture);
  const detached = fixture.addCommit({}, null, 'commit fictício fora do branch');
  await assert.rejects(agent.get({ ...defaultMemory, revision: detached }), responseCode('INVALID_REVISION'));
  const path = 'agents/exemplo/memories/preferencia.md';
  fixture.addExternalChanges({ [path]: '../../outro/memories/privado.md' }, { [path]: '120000' });
  await assert.rejects(agent.get(defaultMemory), responseCode('UNSUPPORTED_REPOSITORY_OBJECT'));
  const historical = await agent.get({ ...defaultMemory, revision: fixture.initial });
  assert.equal(historical.head, fixture.initial);
});

test('cursor mantém o commit mesmo após um avanço e não aceita outro escopo', async () => {
  const fixture = new FakeGitHub();
  const agent = create(fixture);
  const files = {};
  for (let index = 0; index < 51; index += 1) {
    files['agents/exemplo/memories/teste-' + String(index).padStart(2, '0') + '.md'] = 'Exemplo fictício';
  }
  fixture.addExternalChanges(files);
  const first = await agent.list({ kind: 'memory' });
  assert.equal(first.items.length, 50);
  fixture.addExternalChanges({ 'agents/exemplo/memories/ultimo.md': 'Fora do snapshot' });
  const page = await agent.list({ kind: 'memory', cursor: first.nextCursor });
  assert.equal(page.head, first.head);
  assert.equal(page.items.length, 2);
  assert.equal(page.nextCursor, null);
  await assert.rejects(create(fixture, { agentId: 'outro' }).list({ kind: 'memory', cursor: first.nextCursor }),
    responseCode('INVALID_CURSOR'));
});

test('skills e arquivos de suporte são validados e acessíveis pelo contrato', async () => {
  const fixture = new FakeGitHub();
  const admin = create(fixture, { role: 'admin' });
  const skill = 'revisar-relatorios';
  const fetched = await admin.get({ kind: 'skill', id: skill });
  assert.match(fetched.content, /^---/);
  const list = await admin.list({ kind: 'skill_file' });
  assert.equal(list.items[0].id, skill + '/referencias/lista.md');
  for (const path of ['../../escapa.md', 'sub\\arquivo.md', 'nome\n.md', 'nome.md\r', '\tref.md', 'ref\0.md',
    'caf\u00e9.md', 'ref\u007f.md', 'a..b.md', 'a.md.', 'com1.txt', 'dir/aux.md', 'a/b/c/d/e.md', 'a'.repeat(65)]) {
    await assert.rejects(admin.put({ kind: 'skill_file', id: skill + '/' + path, expectedRevision: null, content: 'Teste' }),
      responseCode('INVALID_ID'));
  }
  await assert.rejects(admin.put({ kind: 'skill_file', id: 'ausente/arquivo.md', expectedRevision: null, content: 'Teste' }),
    responseCode('SKILL_NOT_FOUND'));
  await assert.rejects(admin.put({ kind: 'skill', id: skill, expectedRevision: fetched.revision, content: 'Inválido' }),
    responseCode('INVALID_CONTENT'));
});
