import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { GitHub } from '../src/github.js';
import { gitBlobSha, hasPortableFrontMatter, parsePortableRecord, renderPortableRecord,
  validateContent, validatePortableRecord } from '../src/model.js';
import { Memobot } from '../src/service.js';
import { FakeGitHub, settings } from './mock-github.js';

const id = 'agent-example';
const folder = 'named-folder';
const doc = { kind: 'memory', id: 'example' };
const record = { id: 'example', created: '2024-02-29T06:07:08.123456Z', source: 'native-memory',
  scope: 'agent', inclusion: 'searchable', body: '\nA synthetic note.\r\n---\r\n' };
const profile = (version = 2, identity = id) => JSON.stringify({ schemaVersion: version, id: identity, name: 'Example' });
const config = version => JSON.stringify({ schemaVersion: version, defaults: {}, agentLayout: 'name-slug' });
const prefix = 'agents/' + folder + '/';
const memoryPath = prefix + 'memories/example.md';

function fixture() {
  const repo = new FakeGitHub();
  const options = { ...settings, role: 'admin', agentId: id };
  const admin = new Memobot(options, new GitHub(options, repo.fetch));
  const revision = (version, files) => {
    repo.head = repo.addCommit({ 'memobot.json': config(version), ...files }, repo.head, 'Fixture revision');
    return repo.head;
  };
  return { repo, admin, revision };
}

test('portable Markdown round-trips Unicode, existing newlines, optional inclusion and scalar headers', () => {
  const text = renderPortableRecord(record);
  assert.equal(hasPortableFrontMatter(text), true);
  assert.deepEqual(parsePortableRecord(doc, text), record);
  assert.equal(validatePortableRecord(doc, text), text);
  const plain = { ...record, scope: 'project:sample-project', source: 'agent-note', body: 'Exemplo com acentuação.' };
  delete plain.inclusion;
  const windows = renderPortableRecord(plain, 'learning').replaceAll('\n', '\r\n');
  assert.deepEqual(parsePortableRecord({ ...doc, kind: 'learning' }, windows), plain);
  for (const scope of ['site:example.org:8443', 'site:https://example.org', 'site:http://[::1]:8080']) {
    const result = renderPortableRecord({ ...plain, scope, created: '2024-02-29T06:07:08+00:00' });
    assert.equal(parsePortableRecord(doc, result).scope, scope);
  }
});

test('record validation rejects mismatched names, invalid dates, nonportable scopes and YAML features', () => {
  const text = renderPortableRecord(record);
  for (const patch of [{ id: '../other' }, { created: '2025-02-29T00:00:00Z' }, { created: '2024-02-29T24:00:00Z' },
    { created: '2024-02-29T00:00:00-03:00' }, { source: 'unlisted' }, { scope: 'user' }, { scope: 'project:../a' },
    { scope: 'site:https://name@example.com' }, { scope: 'site:ftp://example.org' }, { scope: 'site:example.org/path' },
    { scope: 'site:example.org?x' }, { scope: 'site:example.org#x' }, { scope: 'site:example.org:65536' },
    { inclusion: 'invalid' }, { extra: '' }, { body: '\0' }]) {
    assert.throws(() => renderPortableRecord({ ...record, ...patch }), { code: 'INVALID_CONTENT' });
  }
  for (const modified of [text.replace('id: "example"', 'id: "other"'), text.replace('id: "example"', 'id: example'),
    text.replace('source: "native-memory"', 'source: &anchor "native-memory"'),
    text.replace('scope: "agent"', 'scope: "agent"\nscope: "agent"'),
    text.replace('scope: "agent"', '__proto__: "x"'), text.replace('scope: "agent"', 'scope: ["agent"]'),
    text.replace('id: "example"\n', ''), text.replace('scope: "agent"', 'scope: "agent" # comment')]) {
    assert.throws(() => validatePortableRecord(doc, modified), { code: 'INVALID_CONTENT' });
  }
  assert.equal(hasPortableFrontMatter('---\ntitle: "Legacy"\n---\nHistoric note'), false);
});

test('JSON versions and arbitrary stable IDs preserve legacy and reserved-folder rules', async () => {
  const { admin, revision } = fixture();
  for (const version of [1, 2]) {
    assert.equal(validateContent({ kind: 'profile' }, profile(version), id), profile(version));
    assert.equal(validateContent({ kind: 'config' }, config(version), id), config(version));
  }
  assert.throws(() => validateContent({ kind: 'config' }, '{"schemaVersion":2,"defaults":{}}', id), { code: 'INVALID_CONTENT' });
  assert.throws(() => validateContent({ kind: 'profile' }, profile(3), id), { code: 'INVALID_CONTENT' });
  revision(3, { [prefix + 'profile.json']: profile() });
  await assert.rejects(admin.list({ kind: 'memory' }), { code: 'INVALID_CONTENT' });
  for (const files of [
    { [prefix + 'profile.json']: profile(1) },
    { [prefix + 'profile.json']: profile(), 'agents/duplicate/profile.json': profile() },
    { [prefix + 'profile.json']: profile(2, 'openbot-local-skill-catalog') },
    { 'agents/openbot-local-skill-catalog/profile.json': profile() },
    { [prefix + 'profile.json']: profile(), ['agents/' + id + '/instructions.md']: 'Other' },
  ]) {
    revision(2, files);
    await assert.rejects(admin.get({ kind: 'profile' }), { code: 'REMOTE_PATH_CONFLICT' });
  }
});

test('v2 MCP writes require portable records and preserve their original creation time and legacy bytes', async () => {
  const { repo, admin, revision } = fixture();
  const legacy = '<!-- openbot {"sourceId":"example"} -->\n\nUntouched legacy.\r\n';
  revision(2, { [prefix + 'profile.json']: profile(), [memoryPath]: legacy });
  assert.equal((await admin.get(doc)).content, legacy);
  assert.equal((await admin.put({ ...doc, content: legacy, expectedRevision: gitBlobSha(legacy) })).changed, false);
  await assert.rejects(admin.put({ ...doc, content: 'bare replacement', expectedRevision: gitBlobSha(legacy) }),
    { code: 'INVALID_CONTENT' });
  await assert.rejects(admin.put({ kind: 'learning', id: 'example', content: 'bare addition', expectedRevision: null }),
    { code: 'INVALID_CONTENT' });
  const current = renderPortableRecord(record);
  const historicalYaml = '---\nid: example\ncreated: yesterday\nsource: legacy\nscope: agent\n---\nLegacy note';
  revision(2, { [prefix + 'profile.json']: profile(), [memoryPath]: historicalYaml });
  assert.equal((await admin.get(doc)).content, historicalYaml);
  await admin.put({ ...doc, content: current, expectedRevision: gitBlobSha(historicalYaml) });
  const differentDate = renderPortableRecord({ ...record, created: '2025-01-01T00:00:00Z' });
  await assert.rejects(admin.put({ ...doc, content: differentDate, expectedRevision: gitBlobSha(current) }), { code: 'INVALID_CONTENT' });
  const updated = renderPortableRecord({ ...record, source: 'user-correction', body: 'Updated.' });
  await admin.put({ ...doc, content: updated, expectedRevision: gitBlobSha(current) });
  assert.equal((await admin.get(doc)).content, updated);
  await assert.rejects(admin.put({ kind: 'config', content: config(1), expectedRevision: gitBlobSha(config(2)) }),
    { code: 'LAYOUT_CHANGE_REQUIRED' });
  await assert.rejects(admin.put({ kind: 'profile', content: profile(1), expectedRevision: gitBlobSha(profile()) }),
    { code: 'LAYOUT_CHANGE_REQUIRED' });
  assert.equal(repo.mutationCalls, 2);
});

test('a historic restore keeps literal Markdown and rejects a legacy profile incompatible with the current slug', async () => {
  const { repo, admin, revision } = fixture();
  const old = '\uFEFFLegacy bytes\r\n';
  const source = revision(1, { ['agents/' + id + '/profile.json']: profile(1), ['agents/' + id + '/memories/example.md']: old });
  let destination = revision(2, { [prefix + 'profile.json']: profile(), [memoryPath]: renderPortableRecord(record) });
  await assert.rejects(admin.restore({ sourceRevision: source, expectedHead: destination, apply: true }), { code: 'INVALID_SNAPSHOT' });
  assert.equal(repo.mutationCalls, 0);
  destination = revision(2, { ['agents/' + id + '/profile.json']: profile(), ['agents/' + id + '/memories/example.md']: 'Other' });
  const restored = await admin.restore({ sourceRevision: source, expectedHead: destination, apply: true });
  assert.equal(restored.applied, true);
  assert.equal((await admin.get(doc)).content, old);
  assert.equal((await admin.get({ kind: 'config' })).content, config(2));
});

const connectorAgentId = 'curador-ficticio';
const connectorFolder = 'agents/curador-de-amostras/';
const connectorMemoryId = 'formato-de-datas';
const connectorRecordPath = connectorFolder + 'memories/' + connectorMemoryId + '.md';
const connectorDocs = [
  ['config', undefined, 'memobot.json'],
  ['profile', undefined, connectorFolder + 'profile.json'],
  ['instructions', undefined, connectorFolder + 'instructions.md'],
  ['memory', connectorMemoryId, connectorRecordPath],
  ['learning', 'unidade-na-medida', connectorFolder + 'learnings/unidade-na-medida.md'],
  ['skill', 'revisar-ficha', connectorFolder + 'skills/revisar-ficha/SKILL.md'],
  ['skill_file', 'revisar-ficha/referencias/checklist.md', connectorFolder + 'skills/revisar-ficha/referencias/checklist.md'],
].map(([kind, id, path]) => ({
  doc: id === undefined ? { kind } : { kind, id },
  path,
  content: readFileSync(new URL('../examples/' + path, import.meta.url), 'utf8'),
}));

for (const method of ['push_files', 'create_or_update_file']) {
  test('connector first export with ' + method + ' is readable as portable v2', async () => {
    const repo = new FakeGitHub();
    const readme = '# Fictitious repository\n';
    const bootstrap = repo.addCommit({ 'README.md': readme }, null, 'Initialize repository');
    repo.head = bootstrap;
    const options = { ...settings, agentId: connectorAgentId };
    const memobot = new Memobot(options, new GitHub(options, repo.fetch));

    if (method === 'push_files') {
      repo.addExternalChanges(Object.fromEntries(connectorDocs.map(({ path, content }) => [path, content])));
    } else {
      const [config, ...documents] = connectorDocs;
      repo.addExternalChanges({ [config.path]: config.content });
      assert.equal((await memobot.get(config.doc)).content, config.content);
      assert.deepEqual((await memobot.list({ kind: 'memory' })).items, []);
      await assert.rejects(memobot.put({ kind: 'memory', id: connectorMemoryId, content: 'Example',
        expectedRevision: null }), { code: 'NOT_FOUND', message: /PROTOCOL\.md/ });
      for (const { path, content } of documents) repo.addExternalChanges({ [path]: content });
    }
    const firstExport = repo.head;
    assert.equal(repo.commits.get(firstExport).files['README.md'], readme);
    for (const { doc, path, content } of connectorDocs) {
      const result = await memobot.get({ ...doc, revision: firstExport });
      assert.equal(result.content, content, path);
      assert.equal(result.revision, gitBlobSha(content), path);
      if (doc.kind === 'memory' || doc.kind === 'learning') {
        assert.equal(validatePortableRecord(doc, result.content), content);
      }
    }

    const memory = { kind: 'memory', id: connectorMemoryId };
    const original = await memobot.get(memory);
    const record = parsePortableRecord(memory, original.content);
    const content = renderPortableRecord({ ...record, body: 'Atualização fictícia do conector.\n' });
    assert.equal(original.revision, gitBlobSha(repo.commits.get(firstExport).files[connectorRecordPath]));
    const updatedHead = repo.addExternalChanges({ [connectorRecordPath]: content });
    const current = await memobot.get(memory);
    assert.equal(current.head, updatedHead);
    assert.equal(current.content, content);
    assert.equal(parsePortableRecord(memory, current.content).created, record.created);
    assert.equal((await memobot.get({ ...memory, revision: firstExport })).content, original.content);
    await assert.rejects(memobot.put({ ...memory, content, expectedRevision: original.revision }),
      { code: 'REVISION_CONFLICT' });
    assert.equal((await memobot.put({ ...memory, content, expectedRevision: current.revision })).changed, false);
    assert.equal(repo.head, updatedHead);
    assert.equal(repo.mutationCalls, 0);
  });
}
