import { open } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { GitHub } from './github.js';
import { dailyRoots, readDailySnapshot } from './daily-stage.js';
import { MemobotError, readConfig, sha } from './model.js';
import { collectBytes, decodeText } from './sync-files.js';
import { runSync } from './sync-run.js';
import { scanDocuments } from './sync-scan.js';

const snapshotLimit = 24 * 1024 * 1024;
const help = [
  'memobotserv sync (--dry-run | --apply) --snapshot <file|->',
  '  --agents-root <directory> --skills-root <directory>',
  '  --repo <owner/repository> [--branch main]   Private GitHub destination and its default branch',
  '  --dry-run --offline                      Validate and scan without a connection',
  '  --apply --expected-head <SHA> --expected-batch <SHA256>',
  '  --expected-digest <SHA256>                Pin the exported content',
  '  --receipt                                 Include paths and revisions in the report',
  '  --daily --expected-manifest <SHA256> --expected-digest <SHA256>   Use a sealed collection',
  '  --allow-partial                           Apply explicitly accepted coverage gaps',
  'Environment: MEMOBOT_AGENTS_ROOT, MEMOBOT_SKILLS_ROOT, MEMOBOT_GITHUB_REPO,',
  '  MEMOBOT_GITHUB_BRANCH, MEMOBOT_GITHUB_TOKEN and MEMOBOT_SYNC_GITLEAKS.',
  '  Online access requires MEMOBOT_GITHUB_REPO_ID, the approved numeric GitHub repository ID.',
].join('\n');

try {
  const opts = options(process.argv.slice(2));
  if (opts.help) {
    console.log(help);
  } else {
    const env = process.env;
    const roots = opts.daily ? dailyRoots(env) : {
      agents: opts['agents-root'] ?? env.MEMOBOT_AGENTS_ROOT,
      skills: opts['skills-root'] ?? env.MEMOBOT_SKILLS_ROOT,
    };
    if (!roots.agents || !roots.skills) invalidArguments();
    const scan = documents => scanDocuments(documents, env);
    const settings = opts.offline ? undefined : readConfig({
      MEMOBOT_AGENT_ID: 'sync',
      MEMOBOT_GITHUB_REPO: opts.repo ?? env.MEMOBOT_GITHUB_REPO,
      MEMOBOT_GITHUB_REPO_ID: env.MEMOBOT_GITHUB_REPO_ID,
      MEMOBOT_GITHUB_BRANCH: opts.branch ?? env.MEMOBOT_GITHUB_BRANCH ?? 'main',
      MEMOBOT_GITHUB_TOKEN: env.MEMOBOT_GITHUB_TOKEN,
    });
    const github = settings && new GitHub(settings, fetch, scan);
    const collection = opts.daily ? await readDailySnapshot(opts.snapshot, roots, env) : undefined;
    if (collection && (collection.manifestSha256 !== opts['expected-manifest'] || collection.digest !== opts['expected-digest'])) {
      throw new MemobotError('EXPORT_CONFLICT', 'The collection differs from the sealed manifest.');
    }
    const report = await runSync({
      input: collection ? collection.input : await loadSnapshot(opts.snapshot), roots, scan, github, daily: opts.daily,
      dryRun: opts['dry-run'], allowPartial: opts['allow-partial'],
      expectedHead: opts['expected-head'], expectedBatch: opts['expected-batch'],
      expectedDigest: opts['expected-digest'], receipt: opts.receipt,
    });
    const target = settings ? { repository: settings.repository, branch: settings.branch } : {};
    console.log(JSON.stringify({ ...target, ...report, ...(collection ? { manifestSha256: collection.manifestSha256 } : {}) }));
  }
} catch (error) {
  const code = error instanceof MemobotError ? error.code : 'SYNC_FAILED';
  const message = error instanceof MemobotError ? error.message : 'Synchronization failed.';
  const diagnosis = code === 'WRITE_UNKNOWN' ? { stage: error.stage, reason: error.reason } : {};
  console.error(JSON.stringify({ error: code, message, ...diagnosis }));
  process.exitCode = {
    SENSITIVE_CONTENT: 2, SCANNER_UNAVAILABLE: 2, INCOMPLETE_EXPORT: 3,
    HEAD_CONFLICT: 4, EXPORT_CONFLICT: 4, WRITE_UNKNOWN: 5,
  }[code] ?? 1;
}

function options(args) {
  let values;
  try {
    const booleans = ['help', 'dry-run', 'apply', 'offline', 'allow-partial', 'receipt', 'daily'];
    const strings = ['snapshot', 'repo', 'branch', 'agents-root', 'skills-root',
      'expected-head', 'expected-batch', 'expected-digest', 'expected-manifest'];
    ({ values } = parseArgs({ args, options: Object.fromEntries([
      ...booleans.map(name => [name, { type: 'boolean' }]),
      ...strings.map(name => [name, { type: 'string' }]),
    ]) }));
  } catch {
    invalidArguments();
  }
  if (values.help) return values;
  if (!values.snapshot || Boolean(values['dry-run']) === Boolean(values.apply) ||
      (values.offline && (!values['dry-run'] || values['expected-head'] || values['expected-batch'])) ||
      (values['allow-partial'] && !values.apply) ||
      (values.daily && (values['allow-partial'] || values['agents-root'] || values['skills-root'] || values.snapshot === '-' ||
        !values['expected-digest'] || !/^[a-f0-9]{64}$/.test(values['expected-manifest'] ?? ''))) ||
      (!values.daily && values['expected-manifest'] !== undefined) ||
      (values.apply && (!values['expected-head'] || !values['expected-batch'])) ||
      (values['expected-head'] !== undefined && !sha.safeParse(values['expected-head']).success) ||
      ['expected-batch', 'expected-digest'].some(name => values[name] !== undefined && !/^[a-f0-9]{64}$/.test(values[name]))) {
    invalidArguments();
  }
  return values;
}

function invalidArguments() {
  throw new MemobotError('INVALID_ARGUMENTS', 'Invalid sync arguments. Run memobotserv sync --help.');
}

async function loadSnapshot(path) {
  try {
    let bytes;
    if (path === '-') {
      bytes = await collectBytes(process.stdin, snapshotLimit);
    } else {
      const handle = await open(path, 'r');
      try {
        const file = await handle.stat();
        if (!file.isFile() || file.size > snapshotLimit) throw new Error();
        bytes = await collectBytes(handle.createReadStream({ autoClose: false }), snapshotLimit);
      } finally {
        await handle.close();
      }
    }
    return JSON.parse(decodeText(bytes));
  } catch {
    throw new MemobotError('INVALID_EXPORT', 'Cannot read the UTF-8 JSON snapshot.');
  }
}
