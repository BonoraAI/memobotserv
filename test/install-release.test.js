import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { prepareRelease, releaseDigest } from '../src/install-release.js';
import integrity from '../src/release-integrity.cjs';

const commit = '1'.repeat(40);
const write = (root, relative, text) => {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const manifest = (name, version = '1.0.0') => JSON.stringify({ name, version });

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'memobot-release-'));
  const remove = fs.promises.rm;
  t.after(() => remove(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const home = path.join(temp, 'home');
  fs.mkdirSync(home);
  const sourceRoot = path.join(temp, 'package');
  write(sourceRoot, 'package.json', manifest('memobotserv'));
  write(sourceRoot, 'src/cli.js', '// Sample fixture.\n');
  write(sourceRoot, 'sync-security/gitleaks.toml', '# test policy');
  write(sourceRoot, 'templates/example.txt', 'Example');
  const packages = {
    '': { name: 'memobotserv', dependencies: { example: '1.0.0' } },
    'node_modules/example': { version: '1.0.0', dependencies: { nested: '2.0.0' } },
    'node_modules/example/node_modules/nested': { version: '2.0.0' },
  };
  const lock = JSON.stringify({ name: 'memobotserv', lockfileVersion: 3, packages });
  write(sourceRoot, 'package-lock.json', lock);
  write(sourceRoot, 'npm-shrinkwrap.json', lock);
  write(sourceRoot, 'node_modules/example/package.json', manifest('example'));
  write(sourceRoot, 'node_modules/example/node_modules/nested/package.json', manifest('nested', '2.0.0'));
  write(sourceRoot, 'node_modules/example/index.js', 'module.exports = 1;');
  return { temp, sourceRoot, home, commit };
}

test('copies the pinned tree, reuses it, and verifies it without importing release code', async t => {
  const setup = fixture(t);
  write(setup.sourceRoot, 'other-private-file.txt', 'Excluded');
  write(setup.sourceRoot, 'node_modules/.bin/example.cmd', 'Ignored npm-generated shim');
  const pins = { ...setup, treeSha256: releaseDigest(setup.sourceRoot) };
  const installed = await prepareRelease(pins);
  assert.equal(installed.root, path.join(pins.home, 'releases', commit));
  assert.equal(fs.existsSync(path.join(installed.root, 'other-private-file.txt')), false);
  assert.equal(fs.existsSync(path.join(installed.root, 'node_modules/.bin')), false);
  assert.deepEqual(await prepareRelease({ ...pins, sourceRoot: 'unused' }), installed);
  const verifier = path.join(setup.temp, 'check.cjs');
  fs.copyFileSync(new URL('../src/release-integrity.cjs', import.meta.url), verifier);
  const child = spawnSync(process.execPath, ['-e',
    "process.stdout.write(require(process.argv[1]).verifyRelease(JSON.parse(process.argv[2])))", verifier, JSON.stringify(pins)],
    { encoding: 'utf8' });
  assert.equal(child.status, 0);
  assert.equal(child.stdout, installed.root);
  write(installed.root, 'node_modules/example/index.js', 'changed');
  await assert.rejects(prepareRelease(pins), { code: 'RELEASE_INTEGRITY' });
  assert.equal(fs.readFileSync(path.join(installed.root, 'node_modules/example/index.js'), 'utf8'), 'changed');
});

test('reconstructs only the locked package versions from an npm host and ignores neighboring packages', async t => {
  const { sourceRoot, temp, home } = fixture(t);
  const original = releaseDigest(sourceRoot);
  const host = path.join(temp, 'npm-host/node_modules');
  fs.mkdirSync(host, { recursive: true });
  const packed = path.join(host, 'memobotserv');
  fs.renameSync(sourceRoot, packed);
  fs.unlinkSync(path.join(packed, 'package-lock.json'));
  fs.renameSync(path.join(packed, 'node_modules/example'), path.join(host, 'example'));
  fs.renameSync(path.join(host, 'example/node_modules/nested'), path.join(host, 'nested'));
  write(host, 'unrelated/package.json', manifest('unrelated'));
  assert.equal(releaseDigest(packed), original);
  const result = await prepareRelease({ home, sourceRoot: packed, commit, treeSha256: original });
  assert.equal(fs.existsSync(path.join(result.root, 'node_modules/unrelated')), false);
  write(host, 'nested/package.json', manifest('nested', '1.0.0'));
  assert.throws(() => releaseDigest(packed), { code: 'RELEASE_INTEGRITY' });
});

test('refuses a mismatched digest, path traversal, additional files and directory aliases', async t => {
  const setup = fixture(t);
  const treeSha256 = releaseDigest(setup.sourceRoot);
  const pins = { ...setup, treeSha256 };
  await assert.rejects(prepareRelease({ ...pins, treeSha256: '0'.repeat(64) }), { code: 'RELEASE_INTEGRITY' });
  assert.deepEqual(fs.readdirSync(path.join(setup.home, 'releases')), []);
  await assert.rejects(prepareRelease({ ...pins, commit: '../other' }), { code: 'RELEASE_INTEGRITY' });
  const { root } = await prepareRelease(pins);
  write(root, 'extra.txt', 'Altered tree');
  assert.throws(() => integrity.verifyRelease(pins), { code: 'RELEASE_INTEGRITY' });
  fs.unlinkSync(path.join(root, 'extra.txt'));
  fs.symlinkSync(setup.sourceRoot, path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => integrity.verifyRelease(pins), { code: 'RELEASE_INTEGRITY' });
  fs.symlinkSync(root, path.join(setup.sourceRoot, 'src/alias'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => releaseDigest(setup.sourceRoot), { code: 'RELEASE_INTEGRITY' });
});

function blockedCleanup() {
  return Object.assign(new Error('The fixture staging directory is locked.'), { code: 'EPERM' });
}

test('preserves the primary release error if staging cleanup still fails with EPERM', async t => {
  const setup = fixture(t);
  const releases = path.join(setup.home, 'releases');
  const cleanup = t.mock.method(fs.promises, 'rm', async (staging, options) => {
    assert.equal(path.dirname(staging), releases);
    assert.match(path.basename(staging), /^\.staging-/);
    assert.deepEqual(options, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw blockedCleanup();
  });
  await assert.rejects(prepareRelease({ ...setup, treeSha256: '0'.repeat(64) }),
    { code: 'RELEASE_INTEGRITY', stagingCleanupCode: 'EPERM' });
  assert.equal(cleanup.mock.callCount(), 1);
  assert.equal(fs.existsSync(path.join(releases, commit)), false);
});

for (const altered of [false, true]) {
  test(`checks ${altered ? 'and rejects an altered' : 'a valid'} concurrent release before tolerating EPERM`, async t => {
    const setup = fixture(t);
    const pins = { ...setup, treeSha256: releaseDigest(setup.sourceRoot) };
    const target = path.join(setup.home, 'releases', commit);
    t.mock.method(fs, 'renameSync', (staging, requested) => {
      assert.equal(requested, target);
      fs.cpSync(staging, target, { recursive: true });
      if (altered) write(target, 'src/cli.js', 'altered fixture');
      throw Object.assign(new Error('A concurrent fixture published first.'), { code: 'EEXIST' });
    });
    t.mock.method(fs.promises, 'rm', async staging => {
      assert.notEqual(staging, target);
      throw blockedCleanup();
    });

    if (altered) {
      await assert.rejects(prepareRelease(pins), { code: 'RELEASE_INTEGRITY', stagingCleanupCode: 'EPERM' });
    } else {
      assert.deepEqual(await prepareRelease(pins), { root: target, commit, treeSha256: pins.treeSha256, stagingCleanupPending: true });
    }
  });
}

test('retries staging cleanup after a real Windows file lock clears', { skip: process.platform !== 'win32' }, async t => {
  const setup = fixture(t);
  const rm = fs.promises.rm;
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const program = "$stream = [IO.File]::Open($env:MEMOBOT_FIXTURE_LOCK, 'Open', 'Read', 'Read'); " +
    "try { [Console]::WriteLine('locked'); $null = [Console]::ReadLine() } finally { $stream.Dispose() }";
  t.mock.method(fs.promises, 'rm', async (staging, options) => {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(program, 'utf16le').toString('base64')], {
      env: { SystemRoot: process.env.SystemRoot, MEMOBOT_FIXTURE_LOCK: path.join(staging, 'package.json') },
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const finished = once(child, 'exit');
    const timer = setTimeout(() => child.kill(), 7500);
    let release;
    try {
      const [line] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      assert.equal(line.toString().trim(), 'locked');
      assert.throws(() => fs.rmSync(staging, { recursive: true, maxRetries: 0 }), { code: 'EPERM' });
      release = setTimeout(() => child.stdin.end('\n'), 180);
      await rm(staging, options);
    } finally {
      clearTimeout(release);
      child.stdin.end();
      await finished;
      clearTimeout(timer);
    }
  });
  await assert.rejects(prepareRelease({ ...setup, treeSha256: '0'.repeat(64) }), error =>
    error.code === 'RELEASE_INTEGRITY' && !error.stagingCleanupCode);
  assert.deepEqual(fs.readdirSync(path.join(setup.home, 'releases')), []);
});
