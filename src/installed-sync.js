import { basename, dirname, isAbsolute } from 'node:path';
import { readDailySnapshot } from './daily-stage.js';
import { dailyLaunchState } from './daily-launch-state.js';
import { GitHub } from './github.js';
import { gitHubInstaller } from './install-github.js';
import { requireInstallation } from './install.js';
import { sha256Pattern } from './install-state.js';
import { MemobotError, sha } from './model.js';
import { projectDailySnapshot } from './sync-export.js';
import { isHolderSnapshot, projectHolderSnapshot } from './holder-export.js';
import { confirmHolderApply } from './holder-approval.js';
import { runSync } from './sync-run.js';
import { scanDocuments } from './sync-scan.js';

const noWriteErrors = new Set(['HEAD_CONFLICT', 'EXPORT_CONFLICT', 'INCOMPLETE_EXPORT', 'GITHUB_WRITE_REJECTED',
  'SCANNER_UNAVAILABLE', 'SENSITIVE_CONTENT', 'UNSAFE_MOVE', 'AGENT_PROFILE_REQUIRED', 'LAYOUT_CHANGE_REQUIRED', 'UNSAFE_REPOSITORY']);

export async function runInstalledSync(options, { roots, state, store, token, fetcher = fetch, confirmHolder = confirmHolderApply }) {
  if (['dry-run', 'apply', 'run'].filter(name => options[name]).length !== 1) invalid();
  if (!options.snapshot || !isAbsolute(options.snapshot) ||
      !sha256Pattern.test(options['manifest-sha256'] ?? '') || !sha256Pattern.test(options.digest ?? '') ||
      (options.apply ? !sha.safeParse(options['expected-head']).success ||
        !sha256Pattern.test(options['expected-batch'] ?? '') :
        options['expected-head'] !== undefined || options['expected-batch'] !== undefined)) invalid();
  const localEnv = scanEnv(state.scanner);
  const sealed = await readDailySnapshot(options.snapshot, roots, localEnv);
  const holder = isHolderSnapshot(sealed.input);
  if (holder && options.run) {
    throw new MemobotError('HOLDER_APPROVAL_REQUIRED', 'Use a prévia e a aplicação explícita para exportações de um titular.');
  }
  if (!holder && !state.previewed && !options['dry-run']) {
    throw new MemobotError('PREVIEW_REQUIRED', 'Complete the sealed read-only preview before starting a write.');
  }
  if (sealed.manifestSha256 !== options['manifest-sha256'] || sealed.digest !== options.digest ||
      (holder ? projectHolderSnapshot(sealed.input) : await projectDailySnapshot(sealed.input, roots)).digest !== options.digest) {
    throw new MemobotError('EXPORT_CONFLICT', 'The sealed input no longer matches its receipt.');
  }
  const pending = dailyLaunchState(store.directory);
  const runId = basename(dirname(options.snapshot));
  if (!options['dry-run']) await pending.requireAvailable(runId);

  // This credential is supplied by the user's secure harness process, never by installer state or CLI options.
  if (typeof token !== 'string' || !/^github_pat_[a-zA-Z0-9_]{20,512}$/.test(token)) {
    throw new MemobotError('RUNTIME_VAULT_REQUIRED', 'Supply the repository-scoped GitHub credential from your secure runtime.');
  }
  const env = scanEnv(state.scanner, token);
  const scan = docs => scanDocuments(docs, env);
  const remote = gitHubInstaller(token, scan, fetcher);
  const account = await remote.account(state.owner);
  if (account.ownerId !== state.ownerId) throw new MemobotError('ACCOUNT_MISMATCH', 'The owner identity changed.');
  const github = new GitHub({ repository: state.owner + '/' + state.repo, repositoryId: state.repoId,
    branch: state.branch, token }, fetcher, scan);
  const job = { input: sealed.input, roots, scan, github, expectedDigest: sealed.digest, daily: !holder };
  const preview = await runSync({ ...job, dryRun: true });
  if (!holder && !state.previewed) {
    await store.transact(async () => {
      const latest = await requireInstallation(store);
      if (latest.installationId !== state.installationId || latest.repoId !== state.repoId) {
        throw new MemobotError('INSTALLATION_CONFLICT', 'The local installation changed during this preview.');
      }
      await store.save({ ...latest, previewed: true });
    });
  }
  if (options['dry-run']) return { ...result(preview), plan: preview.plan, secretScan: preview.secretScan };
  if (options.apply && (preview.head !== options['expected-head'] || preview.batchDigest !== options['expected-batch'])) {
    throw new MemobotError('EXPORT_CONFLICT', 'The new preview changed since approval.');
  }
  const reserve = () => store.transact(async () => {
    const latest = await requireInstallation(store);
    if (latest.installationId !== state.installationId || latest.repoId !== state.repoId ||
        latest.release?.commit !== state.release?.commit || latest.release?.treeSha256 !== state.release?.treeSha256) {
      throw new MemobotError('INSTALLATION_CONFLICT', 'The local installation changed during this run.');
    }
    return pending.reserve({ runId, head: preview.head, batchDigest: preview.batchDigest });
  });
  let release = holder ? null : await reserve();
  try {
    const synced = await runSync({ ...job, dryRun: false, expectedHead: preview.head, expectedBatch: preview.batchDigest,
      confirmHolder: async plan => {
        await confirmHolder(plan);
        release = await reserve();
      },
    });
    if (release) await release();
    return result(synced);
  } catch (error) {
    if (!release) throw error;
    if (noWriteErrors.has(error?.code)) {
      await release();
      throw error;
    }
    throw new MemobotError('WRITE_UNKNOWN', 'Reconcile the remote state in read-only mode before resuming.');
  }
}

function result(report) {
  return {
    status: report.status, head: report.head, batchDigest: report.batchDigest, digest: report.digest,
    changes: report.plan.length, ...(report.syncDeferred ? { syncDeferred: true, operation: report.operation } : {}),
    ...(report.agentId ? { agentId: report.agentId, destination: report.destination,
      coverage: report.coverage, counts: report.counts } : {}),
  };
}

export function scanEnv(scanner, token) {
  return { SystemRoot: process.env.SystemRoot, MEMOBOT_SYNC_GITLEAKS: scanner, ...(token ? { MEMOBOT_GITHUB_TOKEN: token } : {}) };
}

function invalid() {
  throw new MemobotError('INVALID_ARGUMENTS', 'See memobotserv --help.');
}
