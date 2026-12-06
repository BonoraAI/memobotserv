'use strict';

// This verifier is copied to the trusted launcher. Use only Node built-ins.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function invalid() {
  const error = new Error('The release path, contents or pinned identity could not be verified.');
  error.code = 'RELEASE_INTEGRITY';
  return error;
}

function checkPins(commit, treeSha256) {
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit) ||
      typeof treeSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(treeSha256)) throw invalid();
}

function directory(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root !== path.resolve(root) ||
      !fs.lstatSync(root).isDirectory() || path.relative(root, fs.realpathSync.native(root)) !== '') throw invalid();
  return root;
}

function safeName(name) {
  return name !== '.' && name !== '..' && !/[\\/:*?"<>|\x00-\x1f]/u.test(name) &&
    !/[ .]$/.test(name) && !/^(?:con|prn|nul|aux|(?:com|lpt)[1-9])(?:\.|$)/i.test(name);
}

function add(entries, key, source) {
  if (!key.split('/').every(safeName)) throw invalid();
  // Directory records are null, file records carry their original absolute path.
  if (entries.has(key) && (entries.get(key) !== null || source !== null)) throw invalid();
  entries.set(key, source);
}

function walk(entries, logical, physical, skipInstalledDependencies = false) {
  directory(physical);
  const seen = new Set();
  for (const item of fs.readdirSync(physical, { withFileTypes: true })) {
    if (!safeName(item.name) || seen.has(item.name.toLowerCase())) throw invalid();
    seen.add(item.name.toLowerCase());
    if (skipInstalledDependencies && item.name === 'node_modules') continue;
    const key = logical ? logical + '/' + item.name : item.name;
    const file = path.join(physical, item.name);
    if (item.isDirectory()) {
      add(entries, key, null);
      walk(entries, key, file);
    } else if (item.isFile()) {
      add(entries, key, file);
    } else throw invalid();
  }
}

function sameFile(a, b) {
  return a.isFile() && b.isFile() && a.nlink === 1n && b.nlink === 1n &&
    a.ino === b.ino && a.dev === b.dev && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

function regularFile(source) {
  const info = fs.lstatSync(source, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || path.relative(source, fs.realpathSync.native(source)) !== '') throw invalid();
  return info;
}

function digestFile(source, destination, buffer) {
  const before = regularFile(source);
  const fd = fs.openSync(source, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let output;
  try {
    if (!sameFile(before, fs.fstatSync(fd, { bigint: true }))) throw invalid();
    if (destination) output = fs.openSync(destination, 'wx', 0o600);
    const hash = createHash('sha256');
    let size;
    while ((size = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, size));
      if (output !== undefined) {
        let offset = 0;
        while (offset < size) offset += fs.writeSync(output, buffer, offset, size - offset);
      }
    }
    if (!sameFile(before, fs.fstatSync(fd, { bigint: true })) || !sameFile(before, regularFile(source))) throw invalid();
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
    if (output !== undefined) fs.closeSync(output);
  }
}

function digestEntries(entries, destination) {
  const tree = createHash('sha256').update('memobotserv runtime tree v1\n');
  const buffer = Buffer.alloc(64 * 1024);
  const seen = new Set();
  for (const key of [...entries.keys()].sort()) {
    if (seen.has(key.toLowerCase())) throw invalid();
    seen.add(key.toLowerCase());
    const source = entries.get(key);
    const target = destination && path.join(destination, key);
    let row;
    if (source === null) {
      if (target) fs.mkdirSync(target, { mode: 0o700 });
      row = ['directory', key];
    } else {
      row = ['file', key, digestFile(source, target, buffer)];
    }
    tree.update(JSON.stringify(row) + '\n', 'utf8');
  }
  return tree.digest('hex');
}

function verifyDirectory(root, treeSha256) {
  const entries = new Map();
  walk(entries, '', root);
  if (digestEntries(entries) !== treeSha256) throw invalid();
}

function verifyRelease({ home, commit, treeSha256 }) {
  try {
    checkPins(commit, treeSha256);
    const releases = directory(path.join(directory(home), 'releases'));
    const root = directory(path.join(releases, commit));
    verifyDirectory(root, treeSha256);
    return root;
  } catch {
    throw invalid();
  }
}

module.exports = { verifyRelease, verifyDirectory, checkPins, directory, regularFile, add, walk, digestEntries, invalid };
