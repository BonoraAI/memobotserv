#!/usr/bin/env node
import { isAbsolute, join } from 'node:path';
import { parseArgs } from 'node:util';
import { beginDaily, parseJson, recordDaily, sealDaily, sealHolderSnapshot } from './daily-stage.js';
import { gitHubInstaller, ghCredential } from './install-github.js';
import { installProject, recordRoutine, requireInstallation, routineSpec, uninstallProject, upgradeProject } from './install.js';
import { commitPattern, detectHarness, localLayout, localStore, regularDirectory, scannerInfo, sha256Pattern, verifyScanner } from './install-state.js';
import { launcherDescriptor, packageRoot, prepareRuntime } from './install-runtime.js';
import { releaseDigest } from './install-release.js';
import { resolvePublicInstall } from './release-discovery.js';
import { runInstalledSync, scanEnv } from './installed-sync.js';
import { MemobotError } from './model.js';
import { collectBytes } from './sync-files.js';
import { scanDocuments } from './sync-scan.js';

const commands = {
  init: { plan: 'boolean', repo: 'string', harness: 'string', 'agents-root': 'string', 'skills-root': 'string',
    time: 'string', timezone: 'string', commit: 'string', 'tree-sha256': 'string' },
  upgrade: { source: 'string', commit: 'string', 'tree-sha256': 'string' },
  'release-digest': {},
  collect: { begin: 'boolean', record: 'boolean', seal: 'boolean', 'run-id': 'string', 'owner-agent': 'string' },
  sync: { snapshot: 'string', 'manifest-sha256': 'string', digest: 'string', 'dry-run': 'boolean', apply: 'boolean',
    run: 'boolean', 'expected-head': 'string', 'expected-batch': 'string' },
  routine: { receipt: 'boolean', record: 'boolean', detached: 'boolean' },
  uninstall: {},
};

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'mcp' && args.length === 0) {
    await import('./index.js');
  } else if (!command || command === '--help' || command === '-h') {
    console.log('memobotserv init [--plan] (show the verified installation command)\n' +
      'memobotserv init --commit SHA --tree-sha256 SHA [--plan] [--repo name] [--harness openbot] [--time HH:mm] [--timezone zone]\n' +
      'memobotserv upgrade --source ABSOLUTE_PATH --commit SHA --tree-sha256 SHA\nmemobotserv release-digest\n' +
      'memobotserv collect --begin | --record --run-id ID | --seal --run-id ID\n' +
      'memobotserv collect --owner-agent ID (sealed snapshot from stdin)\n' +
      'memobotserv sync --snapshot FILE --manifest-sha256 SHA --digest SHA (--dry-run | --run | --apply)\n' +
      'memobotserv routine --receipt | --record | --detached\nmemobotserv uninstall\nmemobotserv mcp');
  } else {
    const result = await dispatch(command, args, localLayout());
    console.log(JSON.stringify(result));
  }
} catch (error) {
  const code = error instanceof MemobotError || error?.code === 'RELEASE_INTEGRITY' ? error.code : 'COMMAND_FAILED';
  console.error(JSON.stringify({ status: code === 'WRITE_UNKNOWN' || code === 'WRITE_HELD' ? 'suspended' : 'failed', code }));
  process.exitCode = code === 'WRITE_UNKNOWN' || code === 'WRITE_HELD' ? 5 : 1;
}

async function dispatch(command, args, layout) {
  if (!Object.hasOwn(commands, command)) invalid();
  const options = parseCommands(args, commands[command]);
  if (['init', 'upgrade', 'release-digest'].includes(command) && process.env.MEMOBOT_GITHUB_TOKEN !== undefined) {
    throw new MemobotError('BOOTSTRAP_TOKEN_PRESENT', 'Use a terminal without the GitHub runtime credential.');
  }
  if (command === 'release-digest') return { treeSha256: await releaseDigest(packageRoot) };
  if (command === 'init' && Object.keys(options).every(name => name === 'plan')) {
    return resolvePublicInstall({ plan: options.plan });
  }
  const store = localStore(layout.directory);
  if (command === 'init') {
    if (options.harness && !['openbot', 'claude-code', 'codex'].includes(options.harness) ||
        Boolean(options['agents-root']) !== Boolean(options['skills-root'])) invalid();
    validatePins(options);
    if (options.plan && releaseDigest(packageRoot) !== options['tree-sha256']) {
      throw new MemobotError('RELEASE_INTEGRITY', 'The downloaded package does not match the approved runtime tree.');
    }
    let scanner;
    return installProject({
      ...options, agentsRoot: options['agents-root'], skillsRoot: options['skills-root'],
      treeSha256: options['tree-sha256'],
    }, {
      store,
      stageRuntime: () => prepareRuntime({ store, sourceRoot: packageRoot, commit: options.commit,
        treeSha256: options['tree-sha256'] }),
      inspectHarness: opts => detectHarness(layout, opts),
      async inspectScanner() {
        scanner = await scannerInfo();
        await scanDocuments([], scanEnv(scanner.scanner));
        return scanner;
      },
      async authenticate() {
        const { login, token } = await ghCredential();
        const github = gitHubInstaller(token, docs => scanDocuments(docs, scanEnv(scanner.scanner, token)));
        return { github, account: await github.account(login) };
      },
    });
  }
  if (command === 'upgrade') {
    validatePins(options);
    if (!options.source || !isAbsolute(options.source)) invalid();
    return upgradeProject(store, current => {
      requireInstalledCode(store, current);
      return prepareRuntime({ store, sourceRoot: options.source, commit: options.commit, treeSha256: options['tree-sha256'] });
    });
  }
  if (command === 'uninstall') return uninstallProject(store);
  const state = await requireInstallation(store);
  requireInstalledCode(store, state.release);
  if (command === 'routine') return routine(options, state, store);
  const roots = { stage: store.stage, agents: await regularDirectory(state.agentsRoot),
    skills: await regularDirectory(state.skillsRoot, { allowMissing: true }) };
  await verifyScanner(state);
  if (command === 'collect') return collect(options, roots, state);
  const token = process.env.MEMOBOT_GITHUB_TOKEN;
  return runInstalledSync(options, { roots, state, store, token });
}

async function collect(options, roots, state) {
  const env = scanEnv(state.scanner);
  if (options['owner-agent'] !== undefined) {
    if (!options['owner-agent'] || Object.keys(options).length !== 1) invalid();
    const input = parseJson(await collectBytes(process.stdin, 2 * 1024 * 1024));
    return sealHolderSnapshot(input, options['owner-agent'], roots, env, docs => scanDocuments(docs, env));
  }
  onlyOne(options, ['begin', 'record', 'seal']);
  if (Boolean(options.begin) === Boolean(options['run-id'])) invalid();
  if (options.begin) return beginDaily(roots, env);
  if (options.record) {
    const value = parseJson(await collectBytes(process.stdin, 2 * 1024 * 1024));
    return recordDaily(options['run-id'], value, roots, env);
  }
  return sealDaily(options['run-id'], roots, env, docs => scanDocuments(docs, env));
}

async function routine(options, state, store) {
  onlyOne(options, ['receipt', 'record', 'detached']);
  if (options.receipt) return { spec: routineSpec(state, store), launcher: launcherDescriptor(store, state),
    receipt: state.routine, previewRequired: !state.previewed };
  return recordRoutine(store, options.detached ? 'detached' : 'recorded', parseJson(await collectBytes(process.stdin, 4096)));
}

function parseCommands(args, spec) {
  try {
    const definitions = Object.fromEntries(Object.entries(spec).map(([name, type]) => [name, { type, multiple: true }]));
    const { values } = parseArgs({ args, options: definitions });
    if (Object.values(values).some(value => value.length !== 1)) invalid();
    return Object.fromEntries(Object.entries(values).map(([name, [value]]) => [name, value]));
  } catch {
    invalid();
  }
}

function onlyOne(options, candidates) {
  if (candidates.filter(name => options[name]).length !== 1) invalid();
}

function validatePins(options) {
  if (!commitPattern.test(options.commit ?? '') || !sha256Pattern.test(options['tree-sha256'] ?? '')) invalid();
}

function requireInstalledCode(store, release) {
  if (release && packageRoot === join(store.directory, 'releases', release.commit)) return;
  throw new MemobotError('LOCAL_LAUNCHER_REQUIRED', 'Start this command from the verified local installation.');
}

function invalid() {
  throw new MemobotError('INVALID_ARGUMENTS', 'See memobotserv --help.');
}
