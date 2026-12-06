'use strict';

const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { lstatSync, readFileSync, realpathSync } = require('node:fs');
const { join, resolve, isAbsolute } = require('node:path');

const verifierSha256 = '__MEMOBOT_VERIFIER_SHA256__';
const permitted = new Set(['collect', 'routine', 'sync', 'mcp', 'upgrade', 'uninstall', '--help', '--preflight']);
const runtime = process.env.MEMOBOT_GITHUB_TOKEN;
const checkAcl = `
$ErrorActionPreference = 'Stop'
$sidType = [Security.Principal.SecurityIdentifier]
$allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544')
$paths = ConvertFrom-Json $env:MEMOBOT_ACL_PATHS
foreach ($path in $paths) {
  $acl = Get-Acl -LiteralPath $path
  if ($path -eq $env:MEMOBOT_ACL_ROOT -and !$acl.AreAccessRulesProtected) { exit 1 }
  if ($acl.GetOwner($sidType).Value -notin $allowed) { exit 1 }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -eq 0) { exit 1 }
  foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
    if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $allowed) { exit 1 }
  }
}
`;

try {
  const [command, ...args] = process.argv.slice(2);
  if (!permitted.has(command) || process.execArgv.length || process.env.NODE_OPTIONS || process.env.NODE_PATH ||
      (runtime !== undefined && command !== 'sync' && command !== 'mcp')) fail('LAUNCH_ENVIRONMENT_UNSAFE');
  const home = __dirname;
  const statePath = join(home, 'installation.json');
  const verifier = join(home, 'release-integrity.cjs');
  assertPrivatePaths(home, [home, statePath, __filename, verifier]);
  const state = JSON.parse(checkedBytes(statePath, 32 * 1024));
  if (state.version !== 1 || state.initialized !== true || !state.release) fail('INSTALLATION_REQUIRED');
  const { commit, treeSha256, node, nodeSha256 } = state.release;
  const caller = state.bootstrap?.caller;
  if (!caller || !['runtime-caller.ps1', 'runtime-caller.sh'].includes(caller.name)) fail('RELEASE_INTEGRITY');
  const callerPath = join(home, caller.name);
  assertPrivatePaths(home, [callerPath]);
  if (typeof node !== 'string' || !isAbsolute(node) || realpathSync(process.execPath) !== node ||
      sha256(checkedBytes(node, 256 * 1024 * 1024)) !== nodeSha256) fail('NODE_CHANGED');

  if (sha256(checkedBytes(__filename, 256 * 1024)) !== state.bootstrap?.launcherSha256 ||
      state.bootstrap.verifierSha256 !== verifierSha256 ||
      sha256(checkedBytes(callerPath, 256 * 1024)) !== caller.sha256 ||
      sha256(checkedBytes(verifier, 256 * 1024)) !== verifierSha256) fail('RELEASE_INTEGRITY');
  const integrity = require(verifier);
  integrity.checkPins(commit, treeSha256);
  const releases = join(home, 'releases');
  assertPrivatePaths(home, [releases, join(releases, commit)]);
  const root = integrity.verifyRelease({ home, commit, treeSha256 });
  if (command !== '--preflight') launch(root, home, state, command, args);
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', code: error?.memobotCode ?? 'RELEASE_INTEGRITY' }));
  process.exitCode = 1;
}

function launch(root, home, state, command, args) {
  const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'TZ'].flatMap(name =>
    process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  if (runtime !== undefined) env.MEMOBOT_GITHUB_TOKEN = runtime;
  if (command === 'mcp') {
    env.MEMOBOT_GITHUB_REPO = `${state.owner}/${state.repo}`;
    env.MEMOBOT_GITHUB_REPO_ID = String(state.repoId);
    env.MEMOBOT_GITHUB_BRANCH = state.branch;
    for (const name of ['MEMOBOT_AGENT_ID', 'MEMOBOT_ROLE']) {
      if (process.env[name] !== undefined) env[name] = process.env[name];
    }
  }
  const launched = spawnSync(state.release.node, [join(root, 'src', 'cli.js'), command, ...args], {
    cwd: home, env, stdio: 'inherit', windowsHide: true, shell: false,
  });
  if (launched.error || launched.status === null) fail('LAUNCH_FAILED');
  process.exitCode = launched.status;
}

function checkedBytes(path, limit) {
  if (realpathSync(path) !== resolve(path)) fail('RELEASE_INTEGRITY');
  const item = lstatSync(path);
  if (!item.isFile() || item.size > limit) fail('RELEASE_INTEGRITY');
  return readFileSync(path);
}

function assertPrivatePaths(home, paths) {
  for (const path of paths) {
    const item = lstatSync(path);
    if (realpathSync(path) !== resolve(path) || (!item.isFile() && !item.isDirectory()) ||
        (process.platform !== 'win32' && (item.uid !== process.getuid() || (item.mode & 0o077) !== 0))) {
      fail('LAUNCH_PERMISSIONS_UNSAFE');
    }
  }
  if (process.platform !== 'win32') return;
  const SystemRoot = process.env.SystemRoot;
  if (!SystemRoot || !isAbsolute(SystemRoot)) fail('LAUNCH_PERMISSIONS_UNSAFE');
  const powershell = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const acl = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(checkAcl, 'utf16le').toString('base64')], {
    env: { SystemRoot, MEMOBOT_ACL_ROOT: home, MEMOBOT_ACL_PATHS: JSON.stringify(paths) },
    shell: false, stdio: 'ignore', timeout: 10_000, windowsHide: true,
  });
  if (acl.error || acl.status !== 0) fail('LAUNCH_PERMISSIONS_UNSAFE');
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function fail(code) {
  throw Object.assign(new Error(code), { memobotCode: code });
}
