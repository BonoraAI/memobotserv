import { createHash, randomUUID } from 'node:crypto';
import { dailyLaunchState } from './daily-launch-state.js';
import { bootstrapMarker, checkPrivateRepository, repoPattern } from './install-github.js';
import { routineReceiptSchema, scheduling } from './install-state.js';
import { launcherDescriptor, prepareLauncher, verifyUpgrade } from './install-runtime.js';
import { routineInstruction } from './harness/openbot.js';
import { MemobotError } from './model.js';

export const openBotInstruction = 'No OpenBot, importe a skill gerada e envie: Execute a skill memobotserv-rotina para concluir a instalação do memobotserv.';
const setupDetails = {
  status: 'harness_setup_required',
  preview: 'requires_openbot_collection',
  command: openBotInstruction,
};

export async function installProject(options, services) {
  const { store, inspectHarness, inspectScanner, authenticate, stageRuntime } = services;
  const prior = await store.read();
  const harness = await inspectHarness({ harness: options.harness ?? prior?.harness,
    agentsRoot: options.agentsRoot ?? prior?.agentsRoot, skillsRoot: options.skillsRoot ?? prior?.skillsRoot });
  if (!harness.supported) return { status: 'harness_not_supported', harness: harness.kind };
  const name = options.repo ?? prior?.repo ?? 'meu_memobotserv';
  if (typeof name !== 'string' || !repoPattern.test(name)) throw fail('INVALID_REPOSITORY', 'Use a GitHub repository name without an owner or a URL.');
  const schedule = scheduling(options.time ?? prior?.time ?? '09:00', options.timezone ?? prior?.timezone);
  const scanner = await inspectScanner();
  const proposed = { ...scanner, ...schedule, harness: harness.kind, repo: name.toLowerCase(),
    agentsRoot: harness.agentsRoot, skillsRoot: harness.skillsRoot };

  if (options.plan) {
    const { account, github } = await authenticate();
    compatible(prior, { ...proposed, ...account });
    const remote = await github.repository(account.owner, proposed.repo);
    if (remote) checkPrivateRepository(remote, account, proposed.repo, prior?.repoId);
    return { status: 'plan', repository: account.owner + '/' + proposed.repo, repositoryExists: Boolean(remote),
      harness: harness.kind, schedule, nativeSetup: 'openbot_session', bootstrapCredential: 'gh_keyring',
      runtimeCredential: 'repository_scoped_token_from_vault' };
  }

  return store.transact(async () => {
    const existing = await store.read();
    if (existing?.release && (existing.release.commit !== options.commit || existing.release.treeSha256 !== options.treeSha256)) {
      throw fail('UPGRADE_REQUIRED', 'Use upgrade to switch the active release.');
    }
    if (existing?.routine && !existing.release) throw fail('LEGACY_ROUTINE', 'Detach the old routine before installing the verified launcher.');
    const prepared = await stageRuntime();
    if (existing?.release && (existing.release.node !== prepared.release.node ||
        existing.release.nodeSha256 !== prepared.release.nodeSha256)) {
      throw fail('NODE_CHANGED', 'The installed launcher pins a different Node.js executable.');
    }
    if (existing?.bootstrap) await verifyUpgrade(store, existing.bootstrap, prepared.release);
    const { account, github } = await authenticate();
    compatible(existing, { ...proposed, ...account });
    let state = existing ?? { version: 1, installationId: randomUUID(), ...proposed, ...account, repoId: null, branch: null,
      initialized: false, previewed: false, routine: null };
    let remote = await github.repository(state.owner, state.repo);
    if (!remote && state.repoId !== null) throw fail('REPOSITORY_MISSING', 'The configured GitHub repository is no longer available.');
    if (remote) checkPrivateRepository(remote, account, state.repo, state.repoId);
    const inspectingExisting = !existing && Boolean(remote);
    if (!existing && !inspectingExisting) await store.save(state);
    if (!remote) remote = await github.createPrivate(state.owner, state.repo, state.installationId);
    const validated = checkPrivateRepository(remote, account, state.repo, state.repoId);
    if (state.branch && state.branch !== validated.branch) throw fail('BRANCH_CHANGED', 'The default branch changed since installation.');
    state = { ...state, ...validated };
    if (!inspectingExisting) await store.save(state);
    const schema = await github.initialize({ ...state, owned: remote.description === bootstrapMarker(state.installationId) });
    if (inspectingExisting) await store.save(state);
    const bootstrap = existing?.bootstrap ?? await prepareLauncher(store, prepared, state.installationId);
    state = { ...state, initialized: true, bootstrap, release: prepared.release };
    await store.save(state);
    return {
      ...setupDetails, repository: state.owner + '/' + state.repo, branch: state.branch, schemaHead: schema.head,
      schemaCreated: schema.schemaCreated, skill: store.skill, time: state.time, timezone: state.timezone,
      launcher: launcherDescriptor(store, state), callerSha256: bootstrap.caller.sha256,
      installationId: state.installationId, commit: prepared.release.commit,
      treeSha256: prepared.release.treeSha256,
      ...(prepared.stagingCleanupPending ? { stagingCleanupPending: true } : {}),
      ...(state.routine ? { status: 'installed', preview: 'passed', routine: state.routine } :
        state.previewed ? { preview: 'passed' } : {}),
    };
  });
}

function compatible(existing, proposed) {
  if (!existing) return;
  for (const field of ['owner', 'ownerId', 'repo', 'harness', 'agentsRoot', 'skillsRoot', 'scanner', 'scannerSha256', 'time', 'timezone']) {
    if (existing[field] !== proposed[field]) throw fail('INSTALLATION_CONFLICT', 'An installation already exists with a different configuration.');
  }
}

export function routineSpec(state, store) {
  const name = 'memobotserv · ' + state.repo;
  const instruction = routineInstruction([
    'Use the installed memobotserv-rotina skill in daily run mode. This routine belongs to the configured memobotserv installation.',
    'Open one fresh round, collect the official OpenBot records locally, and seal the manifest.',
    'Pass sync --run once to the native caller using only that round’s snapshot, manifest SHA-256 and digest. The caller validates the installation before accessing the local vault.',
    'Report only the sanitized result. Stop after a conflict, a failed collection or a suspended write. Do not replay a write with an unknown outcome.',
  ].join('\n'), launcherDescriptor(store, state));
  return { agentId: state.routine?.agentId ?? null, name, instruction, schedule: { kind: 'daily', time: state.time },
    timezone: state.timezone };
}

export async function recordRoutine(store, type, input) {
  const receipt = routineReceiptSchema.safeParse(input);
  if (!receipt.success) throw fail('ROUTINE_RECEIPT_INVALID', 'The OpenBot routine receipt is invalid.');
  return store.transact(async () => {
    const state = await requireInstallation(store);
    if (state.routine) {
      if (Object.keys(receipt.data).some(key => receipt.data[key] !== state.routine[key])) {
        throw fail('ROUTINE_RECEIPT_CONFLICT', 'The receipt identifies a different OpenBot routine.');
      }
      if (type === 'detached') await store.save({ ...state, routine: null });
      return { status: type === 'detached' ? 'routine_detached' : 'routine_recorded' };
    }
    if (type === 'detached') return { status: 'routine_detached' };
    const spec = routineSpec(state, store);
    const expected = createHash('sha256').update(spec.instruction, 'utf8').digest('hex');
    if (spec.name !== receipt.data.name || expected !== receipt.data.fingerprint) {
      throw fail('ROUTINE_RECEIPT_CONFLICT', 'The receipt identifies a different OpenBot routine.');
    }
    if (!state.previewed) throw fail('PREVIEW_REQUIRED', 'Complete the sealed read-only preview before configuring the routine.');
    await store.save({ ...state, routine: receipt.data });
    return { status: 'routine_recorded' };
  });
}

export async function uninstallProject(store) {
  return store.transact(async () => {
    const current = await store.read();
    if (!current) return { status: 'already_uninstalled' };
    if (current.routine) return { status: 'harness_setup_required', action: 'detach_registered_openbot_routine' };
    await dailyLaunchState(store.directory).requireIdle();
    await store.remove();
    return { status: 'uninstalled', repositoryPreserved: true, vaultPreserved: true, stagingPreserved: true };
  });
}

export async function requireInstallation(store) {
  const state = await store.read();
  if (!state?.initialized) throw fail('INSTALLATION_REQUIRED', 'Run memobotserv init first.');
  return state;
}

export async function upgradeProject(store, stageRuntime) {
  return store.transact(async () => {
    const state = await requireInstallation(store);
    const launcher = launcherDescriptor(store, state);
    await dailyLaunchState(store.directory).requireIdle();
    const { release, stagingCleanupPending } = await stageRuntime(state.release);
    if (state.release.node !== release.node || state.release.nodeSha256 !== release.nodeSha256) {
      throw fail('NODE_CHANGED', 'The installed launcher pins a different Node.js executable.');
    }
    await verifyUpgrade(store, state.bootstrap, release);
    if (state.release.commit !== release.commit || state.release.treeSha256 !== release.treeSha256) {
      await store.save({ ...state, release });
    }
    return { status: 'upgraded', commit: release.commit, treeSha256: release.treeSha256, launcher,
      ...(stagingCleanupPending ? { stagingCleanupPending: true } : {}) };
  });
}

function fail(code, text) {
  return new MemobotError(code, text);
}
