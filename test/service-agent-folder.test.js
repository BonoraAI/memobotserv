import assert from 'node:assert/strict';
import test from 'node:test';
import { GitHub } from '../src/github.js';
import { Memobot } from '../src/service.js';
import { FakeGitHub, settings } from './mock-github.js';

const id = 'agent-11111111-1111-1111-1111-111111111111';
const otherId = 'agent-22222222-2222-2222-2222-222222222222';
const slug = 'equipe-tecnica';
const memory = { kind: 'memory', id: 'exemplo' };
const profile = (agentId = id, name = 'Equipe Técnica') => JSON.stringify({ schemaVersion: 1, id: agentId, name });
const filesFor = (folder, contents) => Object.fromEntries(Object.entries(contents)
  .map(([path, content]) => [`agents/${folder}/${path}`, content]));
const config = named => JSON.stringify({ schemaVersion: 1, defaults: {}, ...(named ? { agentLayout: 'name-slug' } : {}) });

function revision(repo, files, named = true) {
  repo.head = repo.addCommit({ 'memobot.json': config(named), ...files }, repo.head, 'Revisão fictícia');
  return repo.head;
}

function service(repo, agentId = id) {
  const options = { ...settings, agentId, role: 'admin' };
  return new Memobot(options, new GitHub(options, repo.fetch));
}

test('o ID estável lê o histórico; listar, escrever e restaurar usam a pasta da revisão de destino', async () => {
  const repo = new FakeGitHub();
  const historical = revision(repo, filesFor(id, { 'profile.json': profile(), 'memories/exemplo.md': 'Anterior' }), false);
  const foreign = filesFor('outro-grupo', { 'profile.json': profile(otherId), 'memories/exemplo.md': 'De outro agente' });
  revision(repo, { ...foreign, ...filesFor(slug, { 'profile.json': profile(), 'memories/exemplo.md': 'Atual' }) });
  const admin = service(repo);
  assert.equal((await admin.get({ ...memory, revision: historical })).content, 'Anterior');
  const current = await admin.get(memory);
  assert.equal(current.content, 'Atual');
  assert.deepEqual((await admin.list({ kind: 'memory' })).items.map(item => item.revision), [current.revision]);
  await admin.put({ ...memory, expectedRevision: current.revision, content: 'Modificada' });
  await admin.put({ kind: 'learning', id: 'nova', expectedRevision: null, content: 'Recente' });
  const restore = { sourceRevision: historical, expectedHead: repo.head };
  assert.deepEqual((await admin.restore(restore)).plan.map(item => item.action), ['delete', 'update']);
  const applied = await admin.restore({ ...restore, apply: true });
  const files = repo.commits.get(applied.head).files;
  assert.equal(files[`agents/${slug}/memories/exemplo.md`], 'Anterior');
  assert.ok(!Object.hasOwn(files, `agents/${slug}/learnings/nova.md`));
  assert.deepEqual(Object.keys(files).filter(path => path.startsWith(`agents/${id}/`)), []);
  for (const [path, value] of Object.entries(foreign)) assert.equal(files[path], value);
});

test('IDs duplicados, nomes ocupados e perfis incoerentes falham antes de gravar', async () => {
  const repo = new FakeGitHub();
  const docs = filesFor(slug, { 'profile.json': profile(), 'memories/exemplo.md': 'Privado' });
  revision(repo, docs);
  await assert.rejects(service(repo, slug).get(memory), { code: 'REMOTE_PATH_CONFLICT' });
  for (const [folder, owner] of [[id, id], [otherId, id], ['openbot-local-skill-catalog', id],
    ['outro-catalogo', 'openbot-local-skill-catalog']]) {
    revision(repo, { ...docs, ...filesFor(folder, { 'profile.json': profile(owner) }) });
    await assert.rejects(service(repo).put({ ...memory, expectedRevision: null, content: 'Teste' }), { code: 'REMOTE_PATH_CONFLICT' });
  }
  revision(repo, { ...docs, ...filesFor(id, { 'instructions.md': 'Pasta legada também presente' }) });
  await assert.rejects(service(repo).list({ kind: 'memory' }), { code: 'REMOTE_PATH_CONFLICT' });
  assert.equal(repo.mutationCalls, 0);
});

test('o histórico aceita uma pasta por ID sem perfil e mantém a criação legada', async () => {
  const repo = new FakeGitHub();
  revision(repo, filesFor(id, { 'memories/exemplo.md': 'Histórico' }), false);
  const admin = service(repo);
  assert.equal((await admin.get(memory)).content, 'Histórico');
  await admin.put({ kind: 'profile', expectedRevision: null, content: profile() });
  assert.equal((await admin.get({ kind: 'profile' })).content, profile());
});

test('a segunda tentativa após mudança do branch resolve novamente a pasta do ID', async () => {
  const repo = new FakeGitHub();
  const docs = { 'profile.json': profile(), 'memories/exemplo.md': 'Histórico' };
  revision(repo, filesFor(id, docs), false);
  let migrate = true;
  const options = { ...settings, agentId: id, role: 'admin' };
  const admin = new Memobot(options, new GitHub(options, async (url, request) => {
    if (request.method === 'POST' && migrate) {
      migrate = false;
      revision(repo, filesFor(slug, docs));
    }
    return repo.fetch(url, request);
  }));
  const previous = await admin.get(memory);
  await admin.put({ ...memory, expectedRevision: previous.revision, content: 'Atualização' });
  const files = repo.commits.get(repo.head).files;
  assert.equal(files[`agents/${slug}/memories/exemplo.md`], 'Atualização');
  assert.ok(!Object.hasOwn(files, `agents/${id}/memories/exemplo.md`));
  assert.equal(repo.mutationCalls, 2);
});

test('layout novo mantém a criação no sincronizador para identidade ausente', async () => {
  const repo = new FakeGitHub();
  const history = revision(repo, filesFor(id, { 'profile.json': profile() }), false);
  revision(repo, filesFor(slug, { 'memories/exemplo.md': 'Pasta sem identidade' }));
  const admin = service(repo);
  assert.deepEqual((await admin.list({ kind: 'memory' })).items, []);
  await assert.rejects(admin.get(memory), { code: 'NOT_FOUND' });
  await assert.rejects(admin.put({ kind: 'profile', expectedRevision: null, content: profile() }), { code: 'NOT_FOUND' });
  await assert.rejects(admin.restore({ sourceRevision: history, expectedHead: repo.head, apply: true }),
    { code: 'INVALID_SNAPSHOT' });
  assert.equal(repo.mutationCalls, 0);
});

test('alterações ao marcador e ao nome no layout novo exigem sincronização', async () => {
  const repo = new FakeGitHub();
  const historical = revision(repo, filesFor(id, { 'profile.json': profile(id, 'Nome histórico') }), false);
  revision(repo, filesFor(slug, { 'profile.json': profile() }));
  const admin = service(repo);
  const currentProfile = await admin.get({ kind: 'profile' });
  await assert.rejects(admin.put({ kind: 'profile', expectedRevision: currentProfile.revision,
    content: profile(id, 'Equipe Tecnica') }), { code: 'LAYOUT_CHANGE_REQUIRED' });
  const currentConfig = await admin.get({ kind: 'config' });
  await assert.rejects(admin.put({ kind: 'config', expectedRevision: currentConfig.revision, content: config(false) }),
    { code: 'LAYOUT_CHANGE_REQUIRED' });
  const restore = { sourceRevision: historical, expectedHead: repo.head };
  await assert.rejects(admin.restore({ ...restore, scope: 'config', apply: true }), { code: 'LAYOUT_CHANGE_REQUIRED' });
  assert.equal(repo.mutationCalls, 0);
  await admin.restore({ ...restore, apply: true });
  const files = repo.commits.get(repo.head).files;
  assert.equal(files[`agents/${slug}/profile.json`], profile(id, 'Nome histórico'));
  assert.ok(!Object.hasOwn(files, `agents/${id}/profile.json`));
  assert.equal(files['memobot.json'], config(true));
});
