import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const sha = value => createHash('sha256').update(value).digest('hex');
const quote = value => `'${value.replaceAll("'", "'\"'\"'")}'`;
const innerQuote = value => `"${value.replace(/["\\$`]/g, '\\$&')}"`.replaceAll("'", "'\"'\"'");
const posixPath = path => process.platform === 'win32' && /^[a-z]:\\/i.test(path)
  ? `/${path[0].toLowerCase()}${path.slice(2).replaceAll('\\', '/')}` : path;
const shell = process.platform === 'win32' ? process.env.MEMOBOT_TEST_POSIX_SH : '/bin/sh';
const marker = '__MEMOBOT_POSIX_ASSIGNMENT__';
const key = 'github_pat_synthetic_for_posix_caller_tests';
const id = '12345678-1234-4234-8234-123456789abc';
const source = await readFile(new URL('../src/runtime-caller.sh', import.meta.url), 'utf8');

test('POSIX template has one installer assignment slot and uses absolute platform tools', () => {
  assert.equal(source.split(marker).length, 2);
  assert.equal(source.split('\n')[1], marker);
  assert.match(source, /\/usr\/bin\/env -i .*"\$node" "\$launcher" --preflight/);
  assert.match(source, /\/usr\/bin\/security find-generic-password -s "memobotserv:\$installation_id" -a memobotserv -w/);
  assert.match(source, /\/usr\/bin\/secret-tool lookup service memobotserv installation "\$installation_id"/);
});

async function fixture(t, os) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, 'memobot-posix-fixture-'));
  t.after(async () => {
    const checked = await realpath(root);
    assert.equal(dirname(checked), temp);
    assert.match(basename(checked), /^memobot-posix-fixture-[a-zA-Z0-9]+$/);
    await rm(checked, { recursive: true, force: true });
  });
  const home = join(root, 'home with spaces');
  const cwd = join(root, 'working area');
  const dbus = 'unix:path=/run/user/1000/bus';
  const log = join(root, 'execution.jsonl');
  const launcher = join(root, 'launcher.cjs');
  const caller = join(root, 'runtime-caller.sh');
  const node = join(root, 'node shim');
  const denyPreflight = join(root, 'deny-preflight');
  const denyVault = join(root, 'deny-vault');
  await Promise.all([mkdir(home), mkdir(cwd), writeFile(log, ''), writeFile(launcher, 'pinned launcher'),
    writeFile(join(root, 'installation.json'), '{}')]);

  async function tool(name, js) {
    const program = join(root, `${name}.cjs`);
    const filename = join(root, name);
    await writeFile(program, js);
    const runtime = process.platform === 'win32'
      ? 'MSYS2_ARG_CONV_EXCL="*"; MSYS2_ENV_CONV_EXCL="*"; export MSYS2_ARG_CONV_EXCL MSYS2_ENV_CONV_EXCL\n' : '';
    const content = `#!/bin/sh\n${runtime}exec ${quote(posixPath(process.execPath))} ${quote(program)} "$@"\n`;
    await writeFile(filename, content, { mode: 0o700 });
    return posixPath(filename);
  }
  const shared = `const fs = require('node:fs');\n` +
    `const log = value => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(value) + '\\n');\n` +
    `const select = names => Object.fromEntries(names.map(name => [name, process.env[name] ?? null]));\n`;
  await tool('node shim', `${shared}
const args = process.argv.slice(2);
const command = args[1];
log({ event: command, args, cwd: process.cwd(), secret: process.env.MEMOBOT_GITHUB_TOKEN === ${JSON.stringify(key)},
  environment: select(['NODE_OPTIONS','NODE_PATH','UNAPPROVED','HOME','MEMOBOT_ROLE','MEMOBOT_AGENT_ID',
    'DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR']) });
if (command === '--preflight') {
  if (process.env.MEMOBOT_GITHUB_TOKEN !== undefined || fs.existsSync(${JSON.stringify(denyPreflight)})) process.exitCode = 23;
  console.log('discarded preflight output');
  console.error('discarded preflight diagnostics');
} else console.log(JSON.stringify({ status: 'fixture', command }));`);
  const vault = await tool('vault shim', `${shared}
log({ event: 'vault', args: process.argv.slice(2), inputToken: process.env.MEMOBOT_GITHUB_TOKEN ?? null,
  environment: select(['NODE_OPTIONS','NODE_PATH','UNAPPROVED','HOME','DBUS_SESSION_BUS_ADDRESS','XDG_RUNTIME_DIR']) });
if (fs.existsSync(${JSON.stringify(denyVault)})) {
  console.error(${JSON.stringify(key)});
  process.exitCode = 1;
} else console.log(${JSON.stringify(key)});`);
  const platform = await tool('platform shim', `console.log(${JSON.stringify(os)});`);
  const hash = await tool('hash shim', `
const crypto = require('node:crypto');
const fs = require('node:fs');
console.log(crypto.createHash('sha256').update(fs.readFileSync(0)).digest('hex') + '  -');`);
  const assignments = [
    ['node', posixPath(node)], ['node_sha256', sha(await readFile(node))],
    ['launcher_sha256', sha(await readFile(launcher))], ['installation_id', id],
  ].map(([name, value]) => `${name}=${quote(value)}`).join('\n');
  const rendered = source.replace(marker, assignments).replace('/usr/bin/uname', quote(platform))
    .replace('/usr/bin/shasum', quote(hash)).replace('/usr/bin/sha256sum', quote(hash))
    .replace('/usr/bin/security', innerQuote(vault)).replace('/usr/bin/secret-tool', innerQuote(vault));
  await writeFile(caller, rendered, { mode: 0o700 });

  const env = {
    HOME: posixPath(home), PATH: posixPath(home), NODE_OPTIONS: '--require not-approved', NODE_PATH: posixPath(home),
    MEMOBOT_GITHUB_TOKEN: 'externally-supplied-mock', UNAPPROVED: 'must not survive', MEMOBOT_AGENT_ID: 'foreign',
    MEMOBOT_ROLE: 'foreign', DBUS_SESSION_BUS_ADDRESS: dbus, XDG_RUNTIME_DIR: posixPath(home),
  };
  const call = (...args) => exec(shell, [posixPath(caller), ...args], { cwd, env, timeout: 25_000 });
  const readLog = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { call, readLog, launcher, node, denyPreflight, denyVault, cwd, home, dbus };
}

for (const os of ['Darwin', 'Linux']) {
  test(`${os} verifies before lookup and hands only the native token to an approved child`, { skip: !shell }, async t => {
    const { call, readLog, cwd, home, dbus } = await fixture(t, os);
    const result = await call('mcp', '--agent-id', 'test-agent_4', '--role', 'agent');
    assert.deepEqual(JSON.parse(result.stdout), { status: 'fixture', command: 'mcp' });
    assert.equal(result.stderr, '');
    const [preflight, vault, child] = await readLog();
    assert.deepEqual([preflight.event, vault.event, child.event], ['--preflight', 'vault', 'mcp']);
    assert.equal(preflight.secret, false);
    assert.equal(vault.inputToken, null);
    assert.equal(child.secret, true);
    assert.equal(child.cwd, cwd);
    assert.deepEqual(child.args.slice(1), ['mcp']);
    assert.equal(child.environment.MEMOBOT_AGENT_ID, 'test-agent_4');
    assert.equal(child.environment.MEMOBOT_ROLE, 'agent');
    assert.equal(child.environment.DBUS_SESSION_BUS_ADDRESS, null);
    assert.equal(child.environment.XDG_RUNTIME_DIR, null);
    for (const invocation of [preflight, vault, child]) {
      assert.equal(invocation.environment.NODE_OPTIONS, null);
      assert.equal(invocation.environment.NODE_PATH, null);
      assert.equal(invocation.environment.UNAPPROVED, null);
      assert.equal(posixPath(invocation.environment.HOME), posixPath(home));
    }
    assert.deepEqual(vault.args, os === 'Darwin'
      ? ['find-generic-password', '-s', `memobotserv:${id}`, '-a', 'memobotserv', '-w']
      : ['lookup', 'service', 'memobotserv', 'installation', id]);
    assert.equal(vault.environment.DBUS_SESSION_BUS_ADDRESS, os === 'Linux' ? dbus : null);
    assert.equal(vault.environment.XDG_RUNTIME_DIR === null ? null : posixPath(vault.environment.XDG_RUNTIME_DIR),
      os === 'Linux' ? posixPath(home) : null);
  });
}

test('POSIX denies changed pins and failed preflight before the vault, and redacts lookup failures', { skip: !shell }, async t => {
  const f = await fixture(t, 'Linux');
  const expect = (error, code) => error.code === 1 && error.stdout === '' &&
    !error.stderr.includes(key) && JSON.parse(error.stderr).code === code;
  await assert.rejects(f.call('mcp', '--agent-id', 'INVALID'), error => expect(error, 'LAUNCH_ENVIRONMENT_UNSAFE'));
  await assert.rejects(f.call('--preflight', 'extra'), error => expect(error, 'LAUNCH_ENVIRONMENT_UNSAFE'));
  const preflight = await f.call('--preflight');
  assert.equal(preflight.stdout, '');
  assert.equal(preflight.stderr, '');
  await writeFile(f.denyPreflight, 'disabled');
  await assert.rejects(f.call('sync'), error => expect(error, 'RELEASE_INTEGRITY'));
  assert.deepEqual((await f.readLog()).map(row => row.event), ['--preflight', '--preflight']);
  await rm(f.denyPreflight);

  const ordinary = await f.call('collect', '--anything', 'preserve args with spaces');
  assert.equal(JSON.parse(ordinary.stdout).command, 'collect');
  const rows = await f.readLog();
  assert.deepEqual(rows.map(row => row.event), ['--preflight', '--preflight', '--preflight', 'collect']);
  assert.deepEqual(rows.at(-1).args.slice(1), ['collect', '--anything', 'preserve args with spaces']);
  assert.equal(rows.at(-1).secret, false);

  await writeFile(f.denyVault, 'disabled');
  await assert.rejects(f.call('sync'), error => expect(error, 'CREDENTIAL_UNAVAILABLE'));
  assert.deepEqual((await f.readLog()).slice(-2).map(row => row.event), ['--preflight', 'vault']);
  await writeFile(f.launcher, 'tampered launcher');
  await assert.rejects(f.call('sync'), error => expect(error, 'RELEASE_INTEGRITY'));
  await writeFile(f.node, 'tampered node');
  await assert.rejects(f.call('sync'), error => expect(error, 'NODE_CHANGED'));
  assert.equal((await f.readLog()).length, 6);
});
