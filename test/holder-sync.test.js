import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GitHub } from '../src/github.js';
import { projectHolderSnapshot } from '../src/holder-export.js';
import { parsePortableRecord } from '../src/model.js';
import { runSync } from '../src/sync-run.js';
import { FakeGitHub, settings } from './mock-github.js';

const agentId = 'agent-12345678-1234-4234-8234-123456789abc';
const someoneElse = 'agent-12345678-1234-4234-8234-123456789abd';
const nativeId = createHash('sha256').update('memory-fixture-1').digest('hex');
const created = '2026-01-01T12:00:00.000Z';
const path = `agents/agente-ficticio/memories/${nativeId}.md`;
const learningPath = 'agents/agente-ficticio/learnings/unidade-de-medida.md';
const otherPath = 'agents/curador-externo/memories/preservado.md';
const memory = { id: nativeId, created, source: 'native-memory', scope: 'agent', body: 'Use datas ISO.', inclusion: 'searchable' };
const note = { id: 'unidade-de-medida', created, source: 'skill-revision', scope: 'project:catalogo', body: 'Informe a unidade com o valor.' };

function envelope(entries = [memory], learnings = { coverage: 'unavailable', entries: [] }) {
  return { schemaVersion: 2, agentId, memories: { coverage: 'complete', entries }, learnings };
}

function repositoryState({ named = true, profile = true } = {}) {
  const remote = new FakeGitHub();
  const config = { schemaVersion: 1, defaults: { namespace: 'ficticio' }, ...(named ? { agentLayout: 'name-slug' } : {}) };
  const files = {
    'memobot.json': JSON.stringify(config),
    'agents/curador-externo/profile.json': JSON.stringify({ schemaVersion: 2, id: 'curador-estavel', name: 'Curador externo' }),
    [otherPath]: 'Memória legada de outra identidade.',
  };
  if (profile) {
    files['agents/agente-ficticio/profile.json'] = JSON.stringify({ schemaVersion: 1, id: agentId, name: 'Agente fictício' });
    files[path] = 'Memória legada do titular.';
  }
  remote.head = remote.addCommit(files, null, 'Fixture initial state');
  const scan = () => {};
  const github = new GitHub(settings, remote.fetch, scan);
  return { remote, github, scan };
}

test('holder projection distinguishes coverage, deduplicates only identical entries and validates ownership', () => {
  const result = projectHolderSnapshot(envelope([memory, memory], { coverage: 'partial', entries: [] }), agentId);
  assert.deepEqual(result.counts, { agents: 1, memories: 1, learnings: 0 });
  assert.deepEqual(result.coverage, [{ agentId, memories: 'complete', learnings: 'partial' }]);
  assert.deepEqual(result.gaps, [{ agentId, category: 'learnings', reason: 'partial' }]);
  assert.equal(result.documents[0].content.includes(memory.body), true);
  assert.throws(() => projectHolderSnapshot(envelope(), someoneElse), { code: 'HOLDER_MISMATCH' });
  assert.throws(() => projectHolderSnapshot(envelope([memory, { ...memory, body: 'another record' }])), { code: 'INVALID_EXPORT' });
  assert.throws(() => projectHolderSnapshot(envelope([], { coverage: 'partial', entries: [note] })), { code: 'INVALID_EXPORT' });
  assert.throws(() => projectHolderSnapshot(envelope([], { coverage: 'complete', entries: [memory] })), { code: 'INVALID_EXPORT' });
});

test('holder preview binds destination, promotes named v1 config and never erases other or absent data', async () => {
  const services = repositoryState();
  const { remote } = services;
  const input = envelope([memory], { coverage: 'complete', entries: [note] });
  const plan = value => runSync({ ...services, input: value, dryRun: true });
  const approved = [];
  const apply = (value, preview, confirmHolder = async result => { approved.push(result.batchDigest); }) =>
    runSync({ ...services, input: value, expectedHead: preview.head, expectedBatch: preview.batchDigest,
      dryRun: false, confirmHolder });
  const preview = await plan(input);
  assert.equal(remote.mutationCalls, 0);
  assert.deepEqual(preview.destination, { repository: settings.repository, repositoryId: settings.repositoryId, branch: 'main' });
  assert.equal(preview.operation, 'promote-schema');
  assert.equal(preview.syncDeferred, true);
  assert.deepEqual(preview.plan.map(item => item.action), ['schema']);
  assert.ok(preview.plan.every(item => !Object.hasOwn(item, 'content')));

  const changed = envelope([{ ...memory, body: 'Nova versão aprovada.' }], input.learnings);
  await assert.rejects(apply(changed, preview), { code: 'EXPORT_CONFLICT' });
  await assert.rejects(apply(input, preview, async () => { throw new Error('Fixture operator refused.'); }), /operator refused/);
  assert.equal(remote.mutationCalls, 0);
  const migration = await apply(input, preview);
  const migrated = remote.commits.get(migration.head).files;
  assert.equal(migrated[path], 'Memória legada do titular.');
  assert.equal(Object.hasOwn(migrated, learningPath), false);
  const contentPlan = await plan(input);
  assert.deepEqual(contentPlan.plan.map(item => item.action).sort(), ['add', 'update']);
  const committed = await apply(input, contentPlan);
  const files = remote.commits.get(committed.head).files;
  assert.deepEqual(JSON.parse(files['memobot.json']), { schemaVersion: 2, defaults: { namespace: 'ficticio' }, agentLayout: 'name-slug' });
  assert.equal(files[otherPath], 'Memória legada de outra identidade.');
  assert.equal(parsePortableRecord({ kind: 'memory', id: nativeId }, files[path]).created, created);
  assert.equal(parsePortableRecord({ kind: 'learning', id: note.id }, files[learningPath]).source, 'skill-revision');

  const next = envelope([{ ...memory, created: '2026-01-02T00:00:00Z' }]);
  assert.equal((await apply(next, await plan(next))).status, 'unchanged');
  assert.equal((await apply(envelope([]), await plan(envelope([])))).status, 'unchanged');
  assert.equal(remote.mutationCalls, 2);
  assert.deepEqual(approved, [preview.batchDigest, contentPlan.batchDigest]);
  assert.deepEqual(remote.commits.get(remote.head).files, files);
});

test('the daily job cannot accept a holder bundle and holder export cannot create or move a profile', async () => {
  const input = envelope();
  const missing = repositoryState({ profile: false });
  await assert.rejects(runSync({ ...missing, input, daily: true, dryRun: true }), { code: 'INCOMPLETE_EXPORT' });
  await assert.rejects(runSync({ ...missing, input, dryRun: true }), { code: 'AGENT_PROFILE_REQUIRED' });
  const legacy = repositoryState({ named: false });
  await assert.rejects(runSync({ ...legacy, input, dryRun: true }), { code: 'LAYOUT_CHANGE_REQUIRED' });
  assert.equal(missing.remote.mutationCalls + legacy.remote.mutationCalls, 0);
});
