import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { GitHub } from '../src/github.js';
import { gitBlobSha, MemobotError, pathFor, validateContent } from '../src/model.js';
import { projectSnapshot } from '../src/sync-export.js';
import { runSync } from '../src/sync-run.js';
import { scanDocuments } from '../src/sync-scan.js';
import { FakeGitHub, settings } from './mock-github.js';
import { createOpenBotSkillRoot } from './openbot-skill-fixtures.js';

const fixture = new URL('./fixtures/', import.meta.url);
const roots = { agents: fileURLToPath(new URL('openbot-agents/', fixture)) };
test.before(async t => { roots.skills = await createOpenBotSkillRoot(t); });
const fixtureJson = readFileSync(new URL('openbot-snapshot.json', fixture), 'utf8');
const example = () => JSON.parse(fixtureJson);
const id = example().agents[0].id;
const folder = 'agents/agente-ficticio/';
const instructions = folder + 'instructions.md';
const fakeScan = () => {};

function setup() {
  const remote = new FakeGitHub();
  const github = new GitHub(settings, remote.fetch, fakeScan);
  return { remote, options: { input: example(), roots, scan: fakeScan, github } };
}

async function apply(options) {
  const preview = await runSync({ ...options, dryRun: true });
  return runSync({ ...options, dryRun: false, expectedHead: preview.head, expectedBatch: preview.batchDigest });
}

test('exporta bytes do pacote instalado e do publicado, por revisão, e mantém o resultado determinístico', async () => {
  const input = example();
  const first = await projectSnapshot(input, roots);
  input.skillManifests.reverse();
  input.agents[0].memories.records.push(input.agents[0].memories.records[0]);
  const repeat = await projectSnapshot(input, roots);
  assert.deepEqual(repeat, first);
  assert.equal(first.documents.length, 9);
  assert.match(first.documents.find(doc => doc.path === folder + 'skills/revisar-relatorios/SKILL.md').content, /revisao 1/);
  assert.match(first.documents.find(doc => doc.path === 'agents/openbot-local-skill-catalog/skills/revisar-relatorios/SKILL.md').content, /revisao 2/);
  assert.deepEqual(first.gaps, []);
  input.agents[0].memories.records.push({ ...input.agents[0].memories.records[0], text: 'outra versão' });
  await assert.rejects(projectSnapshot(input, roots), { code: 'INCONSISTENT_EXPORT' });
});

test('preserva skills oficiais com BOM UTF-8 e nome equivalente entre aspas', () => {
  const doc = pathFor(id, 'skill', 'revisar-relatorios');
  const source = '\uFEFF---\nname: "revisar-relatorios"\ndescription: Revisar.\n---\n\nExemplo.\n';
  assert.equal(validateContent(doc, source, id), source);
  assert.throws(() => validateContent(doc, source.replace('revisar-relatorios', 'apelido-diferente'), id), { code: 'INVALID_CONTENT' });
});

test('prévia, commit do lote, alteração seguinte e repetição sem diferenças', async () => {
  const { remote, options } = setup();
  const preview = await runSync({ ...options, dryRun: true });
  assert.equal(preview.status, 'preview');
  assert.equal(preview.plan.filter(item => item.action === 'add').length, 9);
  assert.equal(remote.mutationCalls, 0);
  const sent = await apply(options);
  assert.equal(sent.status, 'committed');
  assert.equal(sent.head, remote.head);
  assert.equal(sent.batchDigest, preview.batchDigest);
  const commit = remote.commits.get(remote.head);
  assert.ok(commit.files[instructions]);
  assert.ok(commit.files['agents/outro/memories/privado.md']);
  assert.ok(commit.files['.github/fora.md']);
  assert.ok(commit.message.includes(`A ${instructions}`));
  options.input.agents[0].profile.title = 'Outro título fictício';
  const revised = await apply(options);
  assert.deepEqual(revised.plan, [{ action: 'update', path: folder + 'profile.json',
    revision: gitBlobSha(remote.commits.get(remote.head).files[folder + 'profile.json']) }]);
  assert.equal((await apply(options)).status, 'unchanged');
  assert.equal(remote.mutationCalls, 2);
});

test('escopos indisponíveis não apagam dados remotos e aplicação parcial é explícita', async () => {
  const { remote, options } = setup();
  await apply(options);
  const original = remote.commits.get(remote.head).files;
  options.input.agents[0].memories = null;
  options.input.agents[0].learnings = null;
  options.input.agents[0].skills[0].version = 3;
  await assert.rejects(apply(options), { code: 'INCOMPLETE_EXPORT' });
  const result = await apply({ ...options, allowPartial: true });
  assert.equal(result.status, 'committed');
  assert.equal(result.coverage[0].profile, 'complete');
  assert.equal(result.coverage[0].memories, 'unavailable');
  const profilePath = folder + 'profile.json';
  const { [profilePath]: current, ...preserved } = remote.commits.get(remote.head).files;
  const { [profilePath]: previous, ...previousFiles } = original;
  assert.deepEqual(preserved, previousFiles);
  const [link] = JSON.parse(current).metadata.openbot.localSkills;
  assert.equal(link.installedVersion, 3);
  assert.equal(link.exportedVersion, null);
  assert.equal(JSON.parse(previous).metadata.openbot.localSkills[0].exportedVersion, 1);
  assert.equal(remote.mutationCalls, 2);
});

test('rejeita desvio de origem, ZIP incompleto e link local sem ler fora da raiz', async () => {
  const input = example();
  input.agents[0].memories.agentId = 'agent-12345678-1234-4234-8234-123456789abd';
  await assert.rejects(projectSnapshot(input, roots), { code: 'INCONSISTENT_EXPORT' });
  const skillInput = example();
  skillInput.skillManifests[0].files.pop();
  const partial = await projectSnapshot(skillInput, roots);
  assert.ok(partial.gaps.some(gap => gap.reason === 'archive-incompatible'));
  assert.equal(partial.counts.skills, 0);

  const dir = await mkdtemp(join(tmpdir(), 'memobot-sync-test-'));
  try {
    const agents = join(dir, 'agents');
    const unrelated = join(dir, 'unrelated');
    await mkdir(agents);
    await mkdir(unrelated);
    await writeFile(join(unrelated, 'AGENTS.md'), 'Fora da raiz fictícia.');
    await symlink(unrelated, join(agents, id), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(projectSnapshot(example(), { ...roots, agents }), { code: 'UNSAFE_SOURCE' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('detecção ou erro de varredura impede gravação, inclusive chamada direta ao GitHub', async () => {
  const { remote, options } = setup();
  const preview = await runSync({ ...options, dryRun: true });
  for (const code of ['SENSITIVE_CONTENT', 'SCANNER_UNAVAILABLE']) {
    const scan = async () => { throw new MemobotError(code, 'Teste sem conteúdo bruto.'); };
    await assert.rejects(runSync({ ...options, scan, dryRun: false, expectedHead: preview.head,
      expectedBatch: preview.batchDigest }), { code });
    const github = new GitHub(settings, remote.fetch, scan);
    await assert.rejects(github.commit(remote.head, [{ path: instructions, content: 'fictício' }], 'teste', undefined, 'fictício'), { code });
  }
  const secret = 'ghp_' + 'abcdefghij'.repeat(4);
  for (const [path, content, body] of [[instructions, secret, 'texto'], [secret, 'texto', 'texto'],
    [instructions, 'texto', secret]]) {
    await assert.rejects(options.github.commit(remote.head, [{ path, content }], 'teste', undefined, body),
      err => err.code === 'SENSITIVE_CONTENT' && !err.message.includes(secret));
  }
  assert.equal(remote.mutationCalls, 0);
});

test('chamada direta de sync exige o head e o hash do lote', async () => {
  const { remote, options } = setup();
  const preview = await runSync({ ...options, dryRun: true });
  await assert.rejects(runSync({ ...options, dryRun: false, expectedHead: preview.head }), { code: 'PREVIEW_REQUIRED' });
  await assert.rejects(runSync({ ...options, dryRun: false, expectedBatch: preview.batchDigest }), { code: 'PREVIEW_REQUIRED' });
  assert.equal(remote.mutationCalls, 0);
});

test('Gitleaks real bloqueia canário sintético sem revelar o valor', {
  skip: !process.env.MEMOBOT_SYNC_GITLEAKS,
}, () => {
  const canary = 'xoxb-' + ['123456789012', '123456789012', 'FICticioSomenteParaTesteABC'].join('-');
  assert.throws(() => scanDocuments([{ path: instructions, content: canary }], process.env),
    err => err.code === 'SENSITIVE_CONTENT' && !err.message.includes(canary));
  assert.doesNotThrow(() => scanDocuments([{ path: instructions, content: 'Relatório fictício.' }], process.env));
});

test('Gitleaks real verifica prévia e aplicação da migração de um perfil', {
  skip: !process.env.MEMOBOT_SYNC_GITLEAKS,
}, async () => {
  const { remote, options } = setup();
  const from = `agents/${id}/profile.json`;
  const path = folder + 'profile.json';
  const source = JSON.stringify({ schemaVersion: 1, id, name: 'Perfil fictício anterior' }, null, 2) + '\r\n';
  remote.addExternalChanges({ [from]: source });
  const scan = documents => scanDocuments(documents, process.env);
  const github = new GitHub(settings, remote.fetch, scan);
  options.scan = scan;
  options.github = github;

  const preview = await runSync({ ...options, dryRun: true });
  assert.equal(preview.secretScan, 'passed');
  assert.equal(remote.mutationCalls, 0);
  const hash = createHash('sha256').update(source).digest('hex');
  const move = preview.plan.find(item => item.action === 'move');
  assert.deepEqual(move, { action: 'move', agentId: id, from, path, revision: gitBlobSha(source),
    sourceSha256: hash, destinationSha256: hash });
  const configBefore = remote.commits.get(preview.head).files['memobot.json'];
  const marker = preview.plan.find(item => item.action === 'layout');
  const result = await runSync({ ...options, dryRun: false, expectedHead: preview.head, expectedBatch: preview.batchDigest });
  assert.equal(result.status, 'committed');
  const files = remote.commits.get(result.head).files;
  assert.equal(files[from], undefined);
  assert.equal(files[path], source);
  if (marker) {
    assert.equal(marker.defaultsPreserved, true);
    assert.equal(marker.sourceSha256, createHash('sha256').update(configBefore).digest('hex'));
    assert.equal(marker.destinationSha256, createHash('sha256').update(files['memobot.json']).digest('hex'));
    assert.deepEqual(JSON.parse(files['memobot.json']).defaults, JSON.parse(configBefore).defaults);
  }
  assert.equal(remote.mutationCalls, 1);
});

test('Gitleaks real mantém a varredura dos bytes movidos e dos caminhos de origem', {
  skip: !process.env.MEMOBOT_SYNC_GITLEAKS,
}, async () => {
  const { remote, options } = setup();
  const from = `agents/${id}/profile.json`;
  const secret = 'xoxb-' + ['123456789012', '123456789012', 'FICticioSomenteParaTesteABC'].join('-');
  remote.addExternalChanges({ [from]: JSON.stringify({ schemaVersion: 1, id, name: 'Perfil fictício',
    description: secret }) });
  const scan = documents => scanDocuments(documents, process.env);
  await assert.rejects(runSync({ ...options, scan, dryRun: true }),
    error => error.code === 'SENSITIVE_CONTENT' && !error.message.includes(secret));
  const unsafePath = `agents/${['ck', 'example'.repeat(3)].join('_')}/profile.json`;
  assert.throws(() => scan([{ path: unsafePath, content: null }]),
    error => error.code === 'SENSITIVE_CONTENT' && !error.message.includes(unsafePath));
  for (const content of ['', 'trecho fictício inválido', undefined]) {
    assert.throws(() => scan([{ path: from, content }]),
      error => error.code === 'INVALID_CONTENT' && !error.message.includes('trecho fictício'));
  }
  assert.equal(remote.mutationCalls, 0);
});

test('varredura bloqueia chave fictícia distinta da chave ativa', () => {
  const synthetic = ['ck', 'example'.repeat(3)].join('_');
  assert.throws(() => scanDocuments([{ path: instructions, content: synthetic }], {
    MEMOBOT_SYNC_GITLEAKS: process.execPath,
  }), err => err.code === 'SENSITIVE_CONTENT' && !err.message.includes(synthetic));
});

test('recusa lote alterado, concorrência, colisão de caminho e repositório público', async () => {
  const { remote, options } = setup();
  const preview = await runSync({ ...options, dryRun: true });
  const sealed = { ...options, dryRun: false, expectedBatch: preview.batchDigest, expectedHead: preview.head };
  const changed = example();
  changed.agents[0].profile.name = 'Novo nome fictício';
  await assert.rejects(runSync({ ...sealed, input: changed }), { code: 'EXPORT_CONFLICT' });
  remote.addExternalChanges({ 'fora.txt': 'Alteração remota fictícia' });
  await assert.rejects(runSync(sealed), { code: 'HEAD_CONFLICT' });
  remote.addExternalChanges({
    [folder + 'profile.json']: JSON.stringify({ schemaVersion: 1, id, name: 'Agente Fictício' }),
    [folder + 'Instructions.md']: 'Colisão fictícia',
  });
  await assert.rejects(runSync({ ...options, dryRun: true }), { code: 'REMOTE_PATH_CONFLICT' });
  remote.private = false;
  await assert.rejects(runSync({ ...options, dryRun: true }), { code: 'UNSAFE_REPOSITORY' });
  assert.equal(remote.mutationCalls, 0);
});

test('migra a pasta inteira por ID e aplica atualizações somente na rodada seguinte', async () => {
  const { remote, options } = setup();
  const legacy = `agents/${id}/`;
  const previousFiles = {
    [legacy + 'profile.json']: JSON.stringify({ schemaVersion: 1, id, name: 'Perfil legado fictício' }) + '\r\n',
    [legacy + 'instructions.md']: 'Instrução remota com quebra de linha Windows.\r\n',
    [legacy + 'skills/revisar-relatorios/SKILL.md']: '---\nname: revisar-relatorios\ndescription: Fictícia.\n---\n',
    [legacy + 'memories/fora-da-coleta.md']: 'Memória remota fictícia.\r\n',
    [legacy + 'learnings/revisao.md']: 'Aprendizado remoto fictício.\n',
  };
  remote.addExternalChanges(previousFiles);
  options.input.agents[0].memories = null;
  options.input.agents[0].learnings = null;
  const daily = { ...options, daily: true };
  const original = remote.commits.get(remote.head).files;
  const preview = await runSync({ ...daily, dryRun: true });
  assert.equal(preview.operation, 'move-folders');
  assert.equal(preview.syncDeferred, true);
  assert.equal(preview.plan.filter(item => item.action === 'move').length, 5);
  assert.equal(remote.mutationCalls, 0);
  const migrated = await apply(daily);
  assert.equal(migrated.batchDigest, preview.batchDigest);
  assert.equal(migrated.status, 'committed');
  const after = remote.commits.get(migrated.head).files;
  assert.equal(JSON.parse(after['memobot.json']).agentLayout, 'name-slug');
  for (const item of migrated.plan.filter(item => item.action === 'move')) {
    assert.equal(item.agentId, id);
    assert.equal(gitBlobSha(original[item.from]), item.revision);
    assert.equal(after[item.path], original[item.from]);
    assert.equal(after[item.from], undefined);
  }
  assert.equal(after['.github/fora.md'], original['.github/fora.md']);
  assert.equal(after['agents/outro/memories/privado.md'], original['agents/outro/memories/privado.md']);

  const updated = await apply(daily);
  assert.equal(updated.status, 'committed');
  assert.equal(updated.operation, undefined);
  assert.equal((await apply(daily)).status, 'unchanged');

  options.input.agents[0].profile.name = 'Novo nome fictício';
  const beforeRename = remote.commits.get(remote.head).files;
  const renamed = await apply(daily);
  const afterRename = remote.commits.get(renamed.head).files;
  assert.equal(renamed.operation, 'move-folders');
  assert.equal(JSON.parse(afterRename['agents/novo-nome-ficticio/profile.json']).name, 'Agente Fictício');
  for (const { from, path, revision } of renamed.plan) {
    assert.equal(gitBlobSha(beforeRename[from]), revision);
    assert.equal(afterRename[path], beforeRename[from]);
    assert.equal(afterRename[from], undefined);
  }
  assert.equal((await apply(daily)).status, 'committed');
  assert.equal((await apply(daily)).status, 'unchanged');
});

test('aborta movimentação incompleta, alterada, avulsa ou com conteúdo indisponível', async () => {
  const { remote, options } = setup();
  const legacy = `agents/${id}/`;
  const profile = JSON.stringify({ schemaVersion: 1, id, name: 'Fictício antigo' });
  const prior = { [legacy + 'profile.json']: profile, [legacy + 'instructions.md']: 'Texto remoto.' };
  remote.addExternalChanges(prior);
  const path = relative => folder + relative;
  const deletion = relative => ({ path: legacy + relative, content: null, move: { id, to: path(relative) } });
  const pair = (relative, content) => [{ path: path(relative), content }, deletion(relative)];
  const matched = [...pair('profile.json', profile), ...pair('instructions.md', 'Texto remoto.')];
  for (const changes of [[{ path: legacy + 'profile.json', content: null }], pair('profile.json', profile),
    [...pair('profile.json', profile), ...pair('instructions.md', 'Bytes diferentes.')],
    [...matched, { path: folder + 'memories/extra.md', content: 'Criação não prevista.' }]]) {
    await assert.rejects(options.github.commit(remote.head, changes, 'sync fictício', undefined, 'Movimentação fictícia.'),
      { code: 'UNSAFE_MOVE' });
  }
  remote.addExternalChanges({ [legacy + 'segredo.txt']: 'Arquivo fora do formato fictício.' });
  await assert.rejects(runSync({ ...options, dryRun: true }), { code: 'UNSAFE_MOVE' });
  assert.equal(remote.mutationCalls, 0);
});

test('confirma que uma movimentação não carrega escrita extra na resposta recuperada', async () => {
  const { remote, options } = setup();
  const legacy = `agents/${id}/`;
  remote.addExternalChanges({
    [legacy + 'profile.json']: JSON.stringify({ schemaVersion: 1, id, name: 'Fictício antigo' }),
    [legacy + 'instructions.md']: 'Instruções fictícias.',
  });
  const github = new GitHub(settings, async (url, request) => {
    if (new URL(url).pathname !== '/graphql') return remote.fetch(url, request);
    const body = JSON.parse(request.body);
    body.variables.input.fileChanges.additions.push({ path: 'fora.md', contents: Buffer.from('Escrita fictícia inesperada.').toString('base64') });
    await remote.fetch(url, { ...request, body: JSON.stringify(body) });
    throw new Error('Resposta fictícia perdida.');
  }, fakeScan);
  await assert.rejects(apply({ ...options, github }), { code: 'WRITE_UNKNOWN', stage: 'verify_tree' });
  assert.equal(remote.mutationCalls, 1);
});

test('reconcilia perda de resposta sem reenviar e aborta concorrência durante a gravação', async () => {
  const { remote, options } = setup();
  remote.loseNextResponse = true;
  assert.equal((await apply(options)).head, remote.head);
  assert.equal(remote.mutationCalls, 1);
  const github = new GitHub(settings, (url, request) => {
    if (new URL(url).pathname === '/graphql') remote.addExternalChanges({ 'outra.txt': 'Alteração concorrente fictícia' });
    return remote.fetch(url, request);
  }, fakeScan);
  options.input.agents[0].profile.name = 'Outra versão fictícia';
  await assert.rejects(apply({ ...options, github }), { code: 'HEAD_CONFLICT' });
  assert.equal(remote.mutationCalls, 2);
});
