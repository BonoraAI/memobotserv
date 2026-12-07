import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ghCredential, gitHubInstaller } from '../src/install-github.js';
import { installProject, recordRoutine, routineSpec, uninstallProject, upgradeProject } from '../src/install.js';
import { localStore, scannerInfo } from '../src/install-state.js';
import { packageRoot, prepareRuntime } from '../src/install-runtime.js';
import { releaseDigest } from '../src/install-release.js';
import { beginDaily, recordDaily, sealDaily, sealHolderSnapshot } from '../src/daily-stage.js';
import { createOpenBotAdapter, routineFingerprint } from '../src/harness/openbot.js';
import { runInstalledSync, scanEnv } from '../src/installed-sync.js';
import { scanDocuments } from '../src/sync-scan.js';
import { FakeGitHub, settings } from './mock-github.js';
import { createOpenBotSkillRoot } from './openbot-skill-fixtures.js';

const commit = '1'.repeat(40);
const nextCommit = '2'.repeat(40);
const runtimeToken = 'github_pat_' + 'fictitiousruntimeonly'.repeat(2);
const agentsRoot = fileURLToPath(new URL('./fixtures/openbot-agents', import.meta.url));

async function setup(t, { existing, lostCreate = false, scanner, sourceRoot = packageRoot } = {}) {
  const workspace = await mkdtemp(join(await realpath(tmpdir()), 'memobotserv-install-fixture-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const rootPaths = { agentsRoot, skillsRoot: await createOpenBotSkillRoot(t) };
  const store = localStore(join(workspace, 'installation'));
  const remote = new FakeGitHub();
  const account = { login: 'ficticio', id: 123 };
  const privateRepo = { full_name: settings.repository, private: true, visibility: 'private', owner: { id: account.id, login: account.login },
    id: 456, default_branch: 'main' };
  let metadata = existing ? { ...privateRepo, ...existing.metadata } : null;
  if (existing) remote.head = remote.addCommit(existing.files, null, 'Fictitious existing repository');
  const writes = [];
  const scans = [];
  const wire = async (url, request) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, 'https://api.github.com');
    assert.equal(request.redirect, 'error');
    assert.ok([settings.token, runtimeToken].some(token => request.headers.Authorization === 'Bearer ' + token));
    if (pathname === '/user') return Response.json(account);
    if (pathname === '/repos/' + settings.repository) {
      return metadata ? Response.json(metadata) : Response.json({}, { status: 404 });
    }
    if (pathname === '/user/repos') {
      assert.equal(request.method, 'POST');
      const input = JSON.parse(request.body);
      assert.deepEqual({ ...input, description: undefined },
        { name: 'memobotserv', private: true, auto_init: true, description: undefined });
      metadata = { ...privateRepo, description: input.description };
      writes.push('create');
      remote.head = remote.addCommit({ 'README.md': '# Fictitious repository\n' }, null, 'Fictitious GitHub initialization');
      if (lostCreate) throw new Error('Fictitious lost creation response');
      return Response.json(metadata, { status: 201 });
    }
    if (pathname === '/graphql') writes.push('commit');
    return remote.fetch(url, { ...request, headers: { ...request.headers, Authorization: 'Bearer ' + settings.token } });
  };
  const scan = docs => scans.push(docs);
  const github = gitHubInstaller(settings.token, scan, wire);
  const pins = { commit, treeSha256: releaseDigest(sourceRoot) };
  const services = {
    store,
    inspectHarness: async () => ({ kind: 'openbot', supported: true, ...rootPaths }),
    inspectScanner: async () => scanner ?? { scanner: process.execPath, scannerSha256: 'a'.repeat(64) },
    stageRuntime: () => prepareRuntime({ store, sourceRoot, ...pins }),
    authenticate: async () => ({ github, account: await github.account(account.login) }),
  };
  return { store, remote, writes, scans, services, wire, workspace, pins, rootPaths };
}

const options = { repo: 'memobotserv', time: '09:00', timezone: 'Etc/UTC' };

test('clean install, withheld remote response, and repeated init with the same identity', async t => {
  const { store, remote, writes, scans, services, pins } = await setup(t, { lostCreate: true });
  const plan = await installProject({ ...options, plan: true }, services);
  assert.equal(plan.status, 'plan');
  assert.equal(plan.repositoryExists, false);
  assert.equal(await store.read(), null);
  assert.deepEqual(writes, []);
  const installed = await installProject({ ...options, ...pins }, services);
  assert.equal(installed.status, 'harness_setup_required');
  assert.equal(installed.preview, 'requires_openbot_collection');
  assert.equal(installed.schemaCreated, true);
  assert.equal((await store.read()).repoId, 456);
  const files = remote.commits.get(remote.head).files;
  assert.deepEqual(Object.keys(files).sort(), ['README.md', 'memobot.json']);
  assert.equal(JSON.parse(files['memobot.json']).agentLayout, 'name-slug');
  assert.equal(JSON.parse(files['memobot.json']).schemaVersion, 2);
  assert.ok(scans.flat().some(doc => doc.path === 'memobot.json'));
  assert.match(await readFile(installed.skill, 'utf8'), /create_routine/);
  assert.match(installed.launcher.prefixArgs.at(-1), /runtime-caller\.(?:ps1|sh)$/);
  assert.match(installed.callerSha256, /^[a-f0-9]{64}$/);
  const { executable, prefixArgs } = installed.launcher;
  const preflight = spawnSync(executable, [...prefixArgs, '--preflight'], { encoding: 'utf8', windowsHide: true });
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.equal(preflight.stdout, '');
  const rerun = await installProject({ ...options, ...pins }, services);
  assert.equal(rerun.schemaCreated, false);
  assert.deepEqual(writes, ['create', 'commit']);
  assert.equal((await store.read()).previewed, false);
});

test('existing compatible repository is reused, and unrelated or public repositories are never rewritten', async t => {
  const config = JSON.stringify({ schemaVersion: 1, agentLayout: 'name-slug', defaults: {} });
  const sourceRoot = await fixtureRuntime(t, 'bootstrap');
  for (const [existing, code] of [
    [{ files: { 'memobot.json': config } }, null],
    [{ files: { 'README.md': 'Unrelated data' } }, 'REPOSITORY_UNRELATED'],
    [{ files: { 'memobot.json': config, 'other.txt': 'Unrelated data' } }, 'REPOSITORY_UNRELATED'],
    [{ files: { 'memobot.json': config }, metadata: { private: false, visibility: 'public' } }, 'REPOSITORY_UNSAFE'],
  ]) {
    const { services, store, writes, pins } = await setup(t, { existing, sourceRoot });
    if (code) {
      await assert.rejects(installProject({ ...options, ...pins }, services), { code });
      assert.equal(await store.read(), null);
    }
    else assert.equal((await installProject({ ...options, ...pins }, services)).schemaCreated, false);
    assert.deepEqual(writes, []);
  }
});

test('fictitious init, installed skill, sealed preview, native routine and safe uninstall', async t => {
  const scanner = await scannerInfo().catch(() => null);
  if (!scanner) return t.skip('Configure Gitleaks for the complete fixture flow.');
  const { services, store, remote, wire, writes, pins, rootPaths } = await setup(t, { scanner });
  const installed = await installProject({ ...options, ...pins }, services);
  const skill = await readFile(installed.skill, 'utf8');
  assert.doesNotMatch(skill, /\bnpx\b/);
  const record = await store.read();
  const spec = { ...routineSpec(record, store), agentId: 'agent-12345678-1234-4234-8234-123456789abc' };
  assert.ok(spec.instruction.includes(JSON.stringify(installed.launcher)));
  assert.doesNotMatch(spec.instruction, /\bnpx\b/);
  const { adapter, routines, skillReads } = openBot(spec.agentId, rootPaths.skillsRoot);
  const provisional = { agentId: spec.agentId, routineId: 'fixture-routine', name: spec.name,
    fingerprint: routineFingerprint(spec.instruction) };
  await assert.rejects(recordRoutine(store, 'recorded', provisional), { code: 'PREVIEW_REQUIRED' });
  assert.equal(routines.size, 0);

  const roots = { agents: rootPaths.agentsRoot, skills: rootPaths.skillsRoot, stage: store.stage };
  const env = scanEnv(scanner.scanner);
  const newRound = async () => {
    const { runId } = await beginDaily(roots, env);
    await adapter.collectRecords(value => recordDaily(runId, value, roots, env));
    return sealDaily(runId, roots, env, docs => scanDocuments(docs, env));
  };
  const sync = async (round, mode, approved = {}, confirmHolder) => runInstalledSync({ snapshot: round.snapshot,
    'manifest-sha256': round.manifestSha256, digest: round.digest, [mode]: true, ...approved },
  { roots, state: await store.read(), store, token: runtimeToken, fetcher: wire, confirmHolder });
  const round = await newRound();
  assert.equal(round.secretScan, 'passed');
  await assert.rejects(sync(round, 'run'), { code: 'PREVIEW_REQUIRED' });
  assert.deepEqual(writes, ['create', 'commit']);
  const preview = await sync(round, 'dry-run');
  assert.equal(preview.status, 'preview');
  assert.ok(preview.changes > 0);
  assert.equal(preview.secretScan, 'passed');
  assert.equal(preview.plan.length, preview.changes);
  assert.ok(preview.plan.every(item => !Object.hasOwn(item, 'content')));
  assert.deepEqual(writes, ['create', 'commit']);
  assert.equal((await store.read()).previewed, true);
  assert.deepEqual(skillReads, [2, 1]);
  const receipt = await adapter.createRoutine(spec, undefined, installed.launcher);
  assert.deepEqual(receipt, provisional);
  assert.equal(routines.get(receipt.routineId).active, false);
  assert.equal((await recordRoutine(store, 'recorded', receipt)).status, 'routine_recorded');
  await adapter.activateOwnRoutine(receipt);
  assert.equal(routines.get(receipt.routineId).active, true);
  assert.equal((await sync(await newRound(), 'run')).status, 'committed');
  const syncedHead = remote.head;
  assert.equal((await sync(await newRound(), 'run')).status, 'unchanged');
  assert.equal(remote.head, syncedHead);
  assert.equal(JSON.parse(remote.commits.get(remote.head).files['agents/agente-ficticio/profile.json']).schemaVersion, 2);

  const own = await adapter.collectOwnMemories(spec.agentId);
  own.learnings = { coverage: 'complete', entries: [{ id: 'medida-revisada', created: '2026-01-01T00:00:00Z',
    source: 'user-correction', scope: 'agent', body: 'Indique a unidade da medida.' }] };
  const holder = await sealHolderSnapshot(own, spec.agentId, roots, env, docs => scanDocuments(docs, env));
  await assert.rejects(sync(holder, 'run'), { code: 'HOLDER_APPROVAL_REQUIRED' });
  const holderPreview = await sync(holder, 'dry-run');
  assert.deepEqual(holderPreview.destination, { repository: settings.repository, repositoryId: 456, branch: 'main' });
  assert.equal(holderPreview.agentId, spec.agentId);
  assert.deepEqual(holderPreview.counts, { agents: 1, memories: 1, learnings: 1 });
  assert.equal(remote.head, syncedHead);
  const approved = { 'expected-head': holderPreview.head, 'expected-batch': holderPreview.batchDigest };
  await assert.rejects(sync(holder, 'apply', approved, async () => { throw new Error('Fixture operator refused.'); }), /operator refused/);
  assert.equal(remote.head, syncedHead);
  const uploaded = await sync(holder, 'apply', approved, async actual => assert.equal(actual.batchDigest, holderPreview.batchDigest));
  assert.equal(uploaded.status, 'committed');
  assert.match(remote.commits.get(uploaded.head).files['agents/agente-ficticio/learnings/medida-revisada.md'], /user-correction/);
  assert.equal((await uninstallProject(store)).action, 'detach_registered_openbot_routine');
  await assert.rejects(recordRoutine(store, 'detached', { ...receipt, routineId: 'other-routine' }), { code: 'ROUTINE_RECEIPT_CONFLICT' });
  await adapter.deleteOwnRoutine(receipt);
  // A package update can revise the instruction while the installed routine keeps its original receipt.
  await store.transact(async () => {
    const state = await store.read();
    await store.save({ ...state, routine: { ...receipt, fingerprint: '0'.repeat(64) } });
  });
  await assert.rejects(recordRoutine(store, 'detached', receipt), { code: 'ROUTINE_RECEIPT_CONFLICT' });
  assert.equal((await recordRoutine(store, 'detached', { ...receipt, fingerprint: '0'.repeat(64) })).status, 'routine_detached');
  assert.equal((await recordRoutine(store, 'detached', receipt)).status, 'routine_detached');
  const head = remote.head;
  const result = await uninstallProject(store);
  assert.equal(result.repositoryPreserved, true);
  assert.equal(result.vaultPreserved, true);
  assert.equal(await store.read(), null);
  assert.equal(remote.head, head);
  assert.deepEqual(writes, ['create', 'commit', 'commit', 'commit']);
});

function openBot(agentId, skillsRoot) {
  const skillId = 'local-skill-12345678-1234-4234-8234-123456789abc';
  const slug = 'revisar-relatorios';
  const routines = new Map();
  const skillReads = [];
  const adapter = createOpenBotAdapter({ async call(name, args) {
    switch (name) {
      case 'openbot.list_agents': return { agents: [{ id: agentId }] };
      case 'openbot.read_agent': return { id: args.agentId ?? agentId, name: 'Agente Fictício', title: 'Pesquisa',
        skills: [{ origin: 'local', skillId, installedVersion: 1, enabled: false }] };
      case 'openbot.list_memories':
        assert.deepEqual(args, {});
        return { memories: [{ agentId, id: 'fixture-native-memory', createdAt: '2026-01-01T00:00:00Z',
          text: 'Use datas ISO.', inclusion: 'searchable' }], hasMore: false, nextCursor: null };
      case 'openbot.list_local_skills': return [{ id: skillId, slug, version: 2 }];
      case 'openbot.read_local_skill':
        skillReads.push(args.revision);
        return { id: args.skillId, slug, version: args.revision, files: ['SKILL.md', 'referencias/lista.md'],
          archivePath: join(skillsRoot, skillId, String(args.revision), 'bundle.zip') };
      case 'openbot.list_routines': return {
        routines: [...routines.values()].filter(entry => !args.routineId || args.routineId === entry.id), webhookRoutines: [],
      };
      case 'openbot.create_routine': {
        const { schedule, ...rest } = args;
        const row = { ...rest, id: 'fixture-routine', trigger: { kind: 'schedule', schedule } };
        routines.set(row.id, row);
        return row;
      }
      case 'openbot.update_routine': {
        const row = { ...routines.get(args.routineId), active: true };
        routines.set(row.id, row);
        return row;
      }
      case 'openbot.delete_routine':
        return { deleted: routines.delete(args.routineId), routineId: args.routineId, agentId: args.agentId };
      default: assert.fail(name);
    }
  } });
  return { adapter, routines, skillReads };
}

test('rejects a wrong bootstrap digest before GitHub authentication', async t => {
  const { services, store, writes, pins } = await setup(t);
  const wrong = { ...pins, treeSha256: '0'.repeat(64) };
  await assert.rejects(installProject({ ...options, ...wrong }, { ...services,
    stageRuntime: () => prepareRuntime({ ...wrong, store, sourceRoot: packageRoot }),
    authenticate() { assert.fail('bootstrap must not reach GitHub before integrity verification'); },
  }), { code: 'RELEASE_INTEGRITY' });
  assert.deepEqual(writes, []);
  assert.equal(await store.read(), null);
});

test('standalone launcher starts verified local bytes and explicit upgrade keeps the old launcher', async t => {
  const oldSource = await fixtureRuntime(t, 'old');
  const newSource = await fixtureRuntime(t, 'new');
  const { store, services, pins, writes } = await setup(t, { sourceRoot: oldSource });
  const installed = await installProject({ ...options, ...pins }, services);
  const { release: { node } } = await store.read();
  const script = store.launcher;
  const starter = (command, token) => spawnSync(node, [script, command], { encoding: 'utf8', env: {
    SystemRoot: process.env.SystemRoot,
    ...(token === undefined ? {} : { MEMOBOT_GITHUB_TOKEN: token }), GH_TOKEN: 'fictitious-bootstrap',
  } });
  const launch = (version, command, token) => {
    const child = starter(command, token);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { version, command, hasRuntime: token !== undefined, hasBootstrap: false });
  };
  const token = 'fictitious-runtime-only';
  launch('old', 'collect');
  launch('old', 'sync', token);
  assert.equal(JSON.parse(starter('upgrade', token).stderr).code, 'LAUNCH_ENVIRONMENT_UNSAFE');
  const file = join(store.directory, 'installation.json');
  await setSharedRead(file, true);
  assert.equal(JSON.parse(starter('sync', token).stderr).code, 'LAUNCH_PERMISSIONS_UNSAFE');
  await setSharedRead(file, false);

  const update = { commit: nextCommit, treeSha256: releaseDigest(newSource), sourceRoot: newSource, store };
  await assert.rejects(upgradeProject(store, () => prepareRuntime({ ...update, treeSha256: '0'.repeat(64) })),
    { code: 'RELEASE_INTEGRITY' });
  launch('old', 'sync', token);
  const result = await upgradeProject(store, () => prepareRuntime(update));
  assert.equal(result.commit, nextCommit);
  assert.deepEqual(result.launcher, installed.launcher);
  assert.deepEqual(writes, ['create', 'commit']);
  launch('new', 'sync', token);

  const pending = join(store.directory, 'pending-write.json');
  await writeFile(pending, '{}');
  await assert.rejects(upgradeProject(store, () => assert.fail('An unresolved write must block an upgrade.')), { code: 'WRITE_HELD' });
  await assert.rejects(uninstallProject(store), { code: 'WRITE_HELD' });
  await unlink(pending);

  // A future preparer must not activate a release the stable verifier would refuse.
  const next = await prepareRuntime({ ...update, commit: '3'.repeat(40) });
  await writeFile(join(next.root, 'unexpected.js'), 'Unexpected release bytes');
  await assert.rejects(upgradeProject(store, async () => next), { code: 'RELEASE_INTEGRITY' });
  launch('new', 'sync', token);

  const { root } = await prepareRuntime(update);
  await writeFile(join(root, 'src', 'cli.js'), 'throw new Error("This file must never load");');
  const failed = starter('sync', token);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.deepEqual(JSON.parse(failed.stderr), { status: 'failed', code: 'RELEASE_INTEGRITY' });
});

async function setSharedRead(file, shared) {
  if (process.platform !== 'win32') return chmod(file, shared ? 0o644 : 0o600);
  const icacls = join(process.env.SystemRoot, 'System32', 'icacls.exe');
  const args = shared ? ['/grant', '*S-1-1-0:(R)'] : ['/remove:g', '*S-1-1-0'];
  const changed = spawnSync(icacls, [file, ...args], { stdio: 'ignore', windowsHide: true });
  assert.equal(changed.status, 0);
}

async function fixtureRuntime(t, version) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'memobotserv-release-fixture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const folder of ['src', 'sync-security', 'templates/openbot']) await mkdir(join(dir, folder), { recursive: true });
  const native = process.platform === 'win32' ? 'runtime-caller.ps1' : 'runtime-caller.sh';
  for (const file of ['src/local-launcher.cjs', 'src/release-integrity.cjs', 'src/' + native, 'templates/openbot/SKILL.md']) {
    await writeFile(join(dir, file), await readFile(join(packageRoot, file)));
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'memobotserv', type: 'module' }));
  await writeFile(join(dir, 'npm-shrinkwrap.json'), JSON.stringify({ name: 'memobotserv', lockfileVersion: 3, packages: { '': {} } }));
  await writeFile(join(dir, 'sync-security', 'gitleaks.toml'), '# fixture');
  await writeFile(join(dir, 'src', 'cli.js'), `console.log(JSON.stringify({ version: ${JSON.stringify(version)},
    command: process.argv[2], hasRuntime: process.env.MEMOBOT_GITHUB_TOKEN !== undefined,
    hasBootstrap: process.env.GH_TOKEN !== undefined }));`);
  return dir;
}

test('GitHub CLI must use the OS keyring and keeps the credential outside the command arguments', async () => {
  let calls = 0;
  const fakeCommand = async (_, args, { env }) => {
    calls += 1;
    assert.equal(env.GIT_HUB_TOKEN, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    if (args[1] === 'status') return { stdout: JSON.stringify({ hosts: { 'github.com': [
      { active: true, state: 'success', tokenSource: 'keyring', login: 'ficticio' },
    ] } }) };
    assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com', '--user', 'ficticio']);
    return { stdout: 'fictitious_keyring_value\n' };
  };
  const executable = async () => process.execPath;
  assert.equal((await ghCredential({ command: fakeCommand, executable })).login, 'ficticio');
  assert.equal(calls, 2);
  await assert.rejects(ghCredential({ executable, command: async () => ({ stdout: JSON.stringify({ hosts: { 'github.com': [
    { active: true, state: 'success', tokenSource: 'config file', login: 'ficticio' },
  ] } }) }) }), { code: 'GH_KEYRING_REQUIRED' });
  await assert.rejects(ghCredential({ executable: async () => 'gh', command: () => assert.fail() }), { code: 'GH_KEYRING_REQUIRED' });
});
