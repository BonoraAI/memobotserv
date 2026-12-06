import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const onWindows = { skip: process.platform !== 'win32' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const template = new URL('../src/runtime-caller.ps1', import.meta.url);
const shell = path.join(process.env.SystemRoot ?? '', 'System32/WindowsPowerShell/v1.0/powershell.exe');
const options = { encoding: 'utf8', windowsHide: true, timeout: 30_000 };

function privateFixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'memobot-caller-'));
  const at = name => path.join(home, name);
  t.after(() => fs.rmSync(home, { recursive: true }));
  const installationId = randomUUID();
  const secret = ['github', 'pat', 'fixture' + randomUUID().replaceAll('-', '')].join('_');
  const node = fs.realpathSync(process.execPath);
  const args = ['-NoProfile', '-NoLogo', '-NonInteractive'];
  const setupScript = [
    "$ErrorActionPreference = 'Stop'",
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$dir = [IO.Directory]::GetAccessControl($env:FIXTURE_HOME)',
    '$dir.SetAccessRuleProtection($true, $false)',
    "$dir.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))",
    '[IO.Directory]::SetAccessControl($env:FIXTURE_HOME, $dir)',
    "[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')",
    "$entropy = [Text.Encoding]::UTF8.GetBytes('memobotserv:runtime:' + $env:FIXTURE_ID)",
    "$bytes = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()), $entropy, 'CurrentUser')",
    "[IO.File]::WriteAllBytes([IO.Path]::Combine($env:FIXTURE_HOME, 'runtime-token.dpapi'), $bytes)",
  ].join('\n');
  const prepared = spawnSync(shell, [...args, '-EncodedCommand', Buffer.from(setupScript, 'utf16le').toString('base64')], {
    ...options, env: { SystemRoot: process.env.SystemRoot, FIXTURE_HOME: home, FIXTURE_ID: installationId }, input: secret,
  });
  assert.equal(prepared.status, 0, prepared.stderr);
  const launcher = [
    "const fs = require('node:fs'); const path = require('node:path'); const {createHash} = require('node:crypto');",
    "const argv = process.argv.slice(2); const value = process.env.MEMOBOT_GITHUB_TOKEN;",
    'const expected = ' + JSON.stringify(hash(secret)) + ';',
    "const valid = !!value && createHash('sha256').update(value).digest('hex') === expected;",
    "fs.appendFileSync(path.join(__dirname,'seen.ndjson'), JSON.stringify({argv, present:!!value, valid,",
    " inherited: ['NODE_OPTIONS','NODE_PATH','MEMOBOT_HOSTILE','PSModulePath'].some(key=>key in process.env),",
    " role:process.env.MEMOBOT_ROLE, agent:process.env.MEMOBOT_AGENT_ID})+'\\n');",
    "if(argv[0]==='--preflight') {console.log('preflight sample'); if(fs.existsSync(path.join(__dirname,'deny'))) process.exitCode=1;}",
    "else console.log('operation completed');",
  ].join('\n');
  fs.writeFileSync(at('launcher.cjs'), launcher);
  fs.writeFileSync(at('installation.json'), JSON.stringify({ installationId }));
  const preload = at('preload.cjs');
  fs.writeFileSync(preload, "require('node:fs').writeFileSync(require('node:path').join(__dirname,'injected'),'unsafe');");
  const pins = { installationId, node, nodeSha256: hash(fs.readFileSync(node)), launcherSha256: hash(launcher) };
  function materialize(overrides = {}) {
    const encoded = Buffer.from(JSON.stringify({ ...pins, ...overrides })).toString('base64');
    fs.writeFileSync(at('runtime-caller.ps1'), fs.readFileSync(template, 'utf8').replace('__MEMOBOT_NODE_JSON_B64__', encoded));
  }
  materialize();
  const hostile = { SystemRoot: process.env.SystemRoot, NODE_OPTIONS: '--require=' + JSON.stringify(preload), NODE_PATH: home,
    MEMOBOT_GITHUB_TOKEN: 'hostile-inherited-value', MEMOBOT_HOSTILE: '1', PSModulePath: home, MEMOBOT_ROLE: 'admin' };
  function execute(argv, observeVault = false) {
    let command = [...args, '-File', at('runtime-caller.ps1'), ...argv];
    const env = { ...hostile };
    if (observeVault) {
      // A test-only debugger probe records an attempted vault read without opening the vault or patching the caller.
      const harness = [
        "$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')",
        "$wrapper = [IO.Path]::Combine($env:FIXTURE_HOME,'runtime-caller.ps1')",
        "$null = Set-PSBreakpoint -Script $wrapper -Command Read-Vault -Action { [IO.File]::WriteAllText([IO.Path]::Combine($env:FIXTURE_HOME,'vault-read'), 'yes') }",
        '[string[]]$forwarded = ConvertFrom-Json $env:FIXTURE_ARGS',
        '& $wrapper @forwarded',
        'exit $LASTEXITCODE',
      ].join('\n');
      command = [...args, '-EncodedCommand', Buffer.from(harness, 'utf16le').toString('base64')];
      env.FIXTURE_HOME = home;
      env.FIXTURE_ARGS = JSON.stringify(argv);
    }
    const result = spawnSync(shell, command, { ...options, env });
    assert.ifError(result.error);
    assert.ok(!result.stdout.includes(secret) && !result.stderr.includes(secret));
    assert.ok(!fs.existsSync(at('injected')));
    return result;
  }
  const seen = () => fs.existsSync(at('seen.ndjson')) ?
    fs.readFileSync(at('seen.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { at, execute, materialize, seen };
}

test('the clean preflight precedes DPAPI and MCP receives only the selected identity and vault credential', onWindows, t => {
  const f = privateFixture(t);
  const run = f.execute(['mcp', '--agent-id', 'example'], true);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'operation completed');
  assert.ok(fs.existsSync(f.at('vault-read')));
  assert.deepEqual(f.seen(), [
    { argv: ['--preflight'], present: false, valid: false, inherited: false },
    { argv: ['mcp'], present: true, valid: true, inherited: false, role: 'read-only', agent: 'example' },
  ]);
  const direct = f.execute(['sync', '--snapshot', 'example with spaces.json']);
  assert.equal(direct.status, 0, direct.stderr);
  assert.deepEqual(f.seen().at(-1), {
    argv: ['sync', '--snapshot', 'example with spaces.json'], present: true, valid: true, inherited: false,
  });
});

test('hash and preflight failures prevent any call to the vault reader', onWindows, t => {
  const f = privateFixture(t);
  for (const key of ['nodeSha256', 'launcherSha256']) {
    f.materialize({ [key]: '0'.repeat(64) });
    assert.equal(f.execute(['sync'], true).status, 1);
    assert.deepEqual(f.seen(), []);
    assert.ok(!fs.existsSync(f.at('vault-read')));
  }
  f.materialize();
  fs.writeFileSync(f.at('deny'), '');
  assert.equal(f.execute(['sync'], true).status, 1);
  assert.deepEqual(f.seen().map(row => row.argv), [['--preflight']]);
  assert.ok(!fs.existsSync(f.at('vault-read')));
  fs.unlinkSync(f.at('deny'));
  fs.writeFileSync(f.at('installation.json'), JSON.stringify({ installationId: randomUUID() }));
  assert.equal(f.execute(['sync'], true).status, 1);
  assert.equal(f.seen().length, 1);
  assert.ok(!fs.existsSync(f.at('vault-read')));
});

test('noncredential commands preserve Win32 arguments and never open the vault', onWindows, t => {
  const f = privateFixture(t);
  const argv = ['collect', '', 'with spaces', 'quoted"segment', 'trailing\\', 'a\\\\"b', '$literal'];
  assert.equal(f.execute(argv, true).status, 0);
  assert.deepEqual(f.seen().at(-1), { argv, present: false, valid: false, inherited: false });
  assert.ok(!fs.existsSync(f.at('vault-read')));
  assert.equal(f.execute(['vault-store', '--stdin-fixture']).status, 1);
  assert.equal(f.execute(['vault-store']).status, 1);
});
