import fs from 'node:fs';
import path from 'node:path';
import integrity from './release-integrity.cjs';

const { checkPins, directory, regularFile, add, walk, digestEntries, verifyDirectory, verifyRelease, invalid } = integrity;
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const retryableCleanup = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);

function statIfPresent(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function readMetadata(file) {
  regularFile(file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function resolveDependency(parent, name, boundary) {
  for (let base = parent; ; base = path.dirname(base)) {
    if (path.basename(base) !== 'node_modules') {
      const candidate = path.join(base, 'node_modules', name);
      if (statIfPresent(candidate)) return directory(candidate);
    }
    if (base === boundary || base === path.dirname(base)) throw invalid();
  }
}

function sourceInventory(sourceRoot) {
  directory(sourceRoot);
  const manifestPath = path.join(sourceRoot, 'package.json');
  if (readMetadata(manifestPath).name !== 'memobotserv') throw invalid();
  // npm ships the shrinkwrap with the package, including when installed via npx.
  const lockPath = path.join(sourceRoot, 'npm-shrinkwrap.json');
  const lock = readMetadata(lockPath);
  if (lock.name !== 'memobotserv' || lock.lockfileVersion !== 3 || !Object.hasOwn(lock.packages ?? {}, '')) throw invalid();
  const devLock = path.join(sourceRoot, 'package-lock.json');
  if (statIfPresent(devLock)) {
    regularFile(devLock);
    if (!fs.readFileSync(devLock).equals(fs.readFileSync(lockPath))) throw invalid();
  }
  const entries = new Map();
  add(entries, 'package.json', manifestPath);
  add(entries, 'npm-shrinkwrap.json', lockPath);
  for (const folder of ['src', 'sync-security', 'templates']) {
    add(entries, folder, null);
    walk(entries, folder, path.join(sourceRoot, folder));
  }
  // npm can hoist dependencies above the installed package. Rebuild the lockfile
  // layout and include only its packages, never adjacent applications or bin shims.
  add(entries, 'node_modules', null);
  const container = path.dirname(sourceRoot);
  const boundary = path.basename(container) === 'node_modules' ? path.dirname(container) : sourceRoot;
  const locations = new Map([['', sourceRoot]]);
  for (const key of Object.keys(lock.packages).filter(Boolean).sort()) {
    const split = key.lastIndexOf('node_modules/');
    if (split < 0 || (split > 0 && key[split - 1] !== '/')) throw invalid();
    const parent = split === 0 ? '' : key.slice(0, split - 1);
    const name = key.slice(split + 'node_modules/'.length);
    if (!locations.has(parent) || !packageName.test(name)) throw invalid();
    const dependency = resolveDependency(locations.get(parent), name, boundary);
    const info = readMetadata(path.join(dependency, 'package.json'));
    if (info.name !== name || info.version !== lock.packages[key].version) throw invalid();
    locations.set(key, dependency);
    const parts = key.split('/');
    for (let end = 1; end <= parts.length; end++) add(entries, parts.slice(0, end).join('/'), null);
    walk(entries, key, dependency, true);
  }
  return entries;
}

export function releaseDigest(sourceRoot) {
  try {
    return digestEntries(sourceInventory(sourceRoot));
  } catch {
    throw invalid();
  }
}

export async function prepareRelease({ home, sourceRoot, commit, treeSha256 }) {
  checkPins(commit, treeSha256);
  const releases = path.join(directory(home), 'releases');
  try {
    fs.mkdirSync(releases, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  directory(releases);
  const pins = { home, commit, treeSha256 };
  const target = path.join(releases, commit);
  if (statIfPresent(target)) return { root: verifyRelease(pins), commit, treeSha256 };

  const staging = fs.mkdtempSync(path.join(releases, '.staging-'));
  let preparationError;
  try {
    const digest = digestEntries(sourceInventory(sourceRoot), staging);
    if (digest !== treeSha256) throw invalid();
    verifyDirectory(staging, treeSha256);
    try {
      fs.renameSync(staging, target);
    } catch (error) {
      if (!statIfPresent(target)) throw error;
      // A concurrent installer may have published this pin first.
    }
  } catch (error) {
    preparationError = error;
  }

  const cleanupError = await discardStaging(staging);
  let root;
  try {
    if (preparationError) throw preparationError;
    root = verifyRelease(pins);
  } catch (error) {
    if (cleanupError) error.stagingCleanupCode = cleanupError.code;
    throw error;
  }
  if (cleanupError && !retryableCleanup.has(cleanupError.code)) throw cleanupError;
  return { root, commit, treeSha256, ...(cleanupError ? { stagingCleanupPending: true } : {}) };
}

async function discardStaging(staging) {
  try {
    // The successful rename already removed this name. Clean only the unique directory we created.
    if (!statIfPresent(staging)) return;
    directory(staging);
    await fs.promises.rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    if (error.code !== 'ENOENT') return error;
  }
}
