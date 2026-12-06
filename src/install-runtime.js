import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareRelease } from './install-release.js';
import { MemobotError } from './model.js';

export const packageRoot = resolve(fileURLToPath(new URL('../', import.meta.url)));
const require = createRequire(import.meta.url);

export async function prepareRuntime({ store, sourceRoot, commit, treeSha256 }) {
  const node = await realpath(process.execPath);
  const current = { node, nodeSha256: hash(await readFile(node)) };
  const staged = await prepareRelease({ home: store.directory, sourceRoot, commit, treeSha256 });
  return { root: staged.root, release: { commit, treeSha256, ...current },
    ...(staged.stagingCleanupPending ? { stagingCleanupPending: true } : {}) };
}

export async function prepareLauncher(store, { root, release }, installationId) {
  const verifier = await readFile(resolve(root, 'src', 'release-integrity.cjs'));
  const verifierSha256 = hash(verifier);
  const launcher = await render(root, 'local-launcher.cjs', '__MEMOBOT_VERIFIER_SHA256__', verifierSha256);
  const launcherSha256 = hash(launcher);
  const native = await nativeCaller(root, { node: release.node, nodeSha256: release.nodeSha256, launcherSha256, installationId });
  await store.prepare(root, { 'release-integrity.cjs': verifier, 'launcher.cjs': launcher, [native.name]: native.bytes });
  return { launcherSha256, verifierSha256, caller: { name: native.name, executable: native.executable, sha256: hash(native.bytes) } };
}

export async function verifyUpgrade(store, bootstrap, release) {
  const verifier = resolve(store.directory, 'release-integrity.cjs');
  const caller = bootstrap?.caller && resolve(store.directory, bootstrap.caller.name);
  if (!bootstrap || await realpath(verifier) !== verifier || await realpath(store.launcher) !== store.launcher ||
      hash(await readFile(verifier)) !== bootstrap.verifierSha256 ||
      hash(await readFile(store.launcher)) !== bootstrap.launcherSha256 || !caller ||
      await realpath(caller) !== caller || hash(await readFile(caller)) !== bootstrap.caller.sha256) {
    throw new MemobotError('RELEASE_INTEGRITY', 'The stable local launcher or verifier changed.');
  }
  require(verifier).verifyRelease({ home: store.directory, commit: release.commit, treeSha256: release.treeSha256 });
}

export function launcherDescriptor(store, state) {
  if (!state.release || !state.bootstrap?.caller) {
    throw new MemobotError('INSTALLATION_REQUIRED', 'Install a verified local release first.');
  }
  const { name, executable } = state.bootstrap.caller;
  const script = resolve(store.directory, name);
  return { executable, prefixArgs: name === 'runtime-caller.ps1' ? ['-NoProfile', '-NoLogo', '-File', script] : [script] };
}

async function nativeCaller(root, pins) {
  if (process.platform === 'win32') {
    const name = 'runtime-caller.ps1';
    const executable = await realpath(resolve(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
    return { name, executable, bytes: await render(root, name, '__MEMOBOT_NODE_JSON_B64__',
      Buffer.from(JSON.stringify(pins)).toString('base64')) };
  }
  if (process.platform === 'linux' || process.platform === 'darwin') {
    const name = 'runtime-caller.sh';
    const keys = { node: pins.node, node_sha256: pins.nodeSha256, launcher_sha256: pins.launcherSha256,
      installation_id: pins.installationId };
    const script = Object.entries(keys).map(([key, value]) => `${key}='${value.replaceAll("'", "'\"'\"'")}'`).join('\n');
    return { name, executable: '/bin/sh', bytes: await render(root, name, '__MEMOBOT_POSIX_ASSIGNMENT__', script) };
  }
  throw new MemobotError('RUNTIME_PLATFORM_UNSUPPORTED', 'A native credential caller is not available on this platform.');
}

async function render(root, name, marker, replacement) {
  const template = await readFile(resolve(root, 'src', name), 'utf8');
  if (template.split(marker).length !== 2) {
    throw new MemobotError('RELEASE_INTEGRITY', 'The verified artifact has an invalid launcher template.');
  }
  return Buffer.from(template.replace(marker, () => replacement));
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
