import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { requirePrivatePath } from './daily-stage.js';
import { ownerPattern, repoPattern } from './install-github.js';
import { MemobotError } from './model.js';

export const sha256Pattern = /^[a-f0-9]{64}$/;
export const commitPattern = /^[a-f0-9]{40}$/;
const idPattern = /^[a-zA-Z0-9_.:-]{1,128}$/;
const clockPattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const digest = z.string().regex(sha256Pattern);
const exec = promisify(execFile);
const makeWindowsFolder = `
$ErrorActionPreference = 'Stop'
$path = $env:MEMOBOT_INSTALL_DIR
$current = [Security.Principal.WindowsIdentity]::GetCurrent().User
$security = [Security.AccessControl.DirectorySecurity]::new()
$security.SetOwner($current)
$security.SetAccessRuleProtection($true, $false)
foreach ($principal in @($current.Value, 'S-1-5-18', 'S-1-5-32-544')) {
  $sid = [Security.Principal.SecurityIdentifier]::new($principal)
  $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl',
    'ContainerInherit, ObjectInherit', 'None', 'Allow')
  $security.AddAccessRule($rule)
}
[IO.Directory]::CreateDirectory($path, $security) | Out-Null
`;
const repositoryId = z.number().int().positive();
const pathValue = z.string().refine(isAbsolute);
export const routineReceiptSchema = z.strictObject({
  agentId: z.string().regex(idPattern), routineId: z.string().regex(idPattern),
  name: z.string().min(1).max(200), fingerprint: digest,
});
const schema = z.strictObject({
  version: z.literal(1), installationId: z.uuid(),
  owner: z.string().regex(ownerPattern), ownerId: repositoryId, repo: z.string().regex(repoPattern),
  repoId: repositoryId.nullable(), branch: z.string().regex(/^[a-z\d][a-z\d_-]{0,99}$/i).nullable(),
  harness: z.literal('openbot'), agentsRoot: pathValue, skillsRoot: pathValue,
  scanner: pathValue, scannerSha256: digest, timezone: z.string().min(1).max(80), time: z.string().regex(clockPattern),
  initialized: z.boolean(), previewed: z.boolean(), routine: routineReceiptSchema.nullable(),
  bootstrap: z.strictObject({ launcherSha256: digest, verifierSha256: digest,
    caller: z.strictObject({ name: z.enum(['runtime-caller.ps1', 'runtime-caller.sh']), executable: pathValue,
      sha256: digest }) }).optional(),
  release: z.strictObject({ commit: z.string().regex(commitPattern), treeSha256: digest,
    node: pathValue, nodeSha256: digest }).optional(),
});

export function localLayout(platform = process.platform, home = userInfo().homedir) {
  const data = platform === 'win32' ? join(home, 'AppData', 'Local') :
    platform === 'darwin' ? join(home, 'Library', 'Application Support') : join(home, '.config');
  const directory = join(data, 'memobotserv');
  const openBotData = platform === 'win32' ? join(home, 'AppData', 'Roaming', 'OpenBot') :
    platform === 'darwin' ? join(data, 'OpenBot') : join(data, 'OpenBot');
  return { directory, agents: join(home, 'OpenBot', 'Agents'), skills: join(openBotData, 'local-skills'),
    claude: join(home, '.claude'), codex: join(home, '.codex') };
}

export function localStore(directory) {
  const statePath = join(directory, 'installation.json');
  const stage = join(directory, 'staging');
  const skill = join(directory, 'memobotserv-rotina', 'SKILL.md');
  const lock = join(directory, 'installation.lock');
  const launcher = join(directory, 'launcher.cjs');
  const env = { SystemRoot: process.env.SystemRoot };
  return {
    directory, stage, skill, launcher,
    async read() {
      if (!(await statIfPresent(statePath))) return null;
      await requirePrivatePath(directory, env);
      await requirePrivatePath(statePath, env, false);
      try {
        const bytes = await readFile(statePath);
        if (bytes.length > 32 * 1024) throw new Error();
        return schema.parse(JSON.parse(bytes.toString('utf8')));
      } catch {
        throw failure('STATE_INVALID', 'The local installation record is invalid.');
      }
    },
    async save(state) {
      const value = schema.parse(state);
      const temporary = join(directory, 'state-' + randomUUID() + '.tmp');
      await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      try {
        await rename(temporary, statePath);
      } finally {
        await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    },
    async prepare(releaseRoot, launcherFiles) {
      await privateFolder(stage, env);
      await privateFolder(join(directory, 'memobotserv-rotina'), env);
      const source = join(releaseRoot, 'templates', 'openbot', 'SKILL.md');
      try {
        await writeFile(skill, await readFile(source), { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      await requirePrivatePath(skill, env, false);
      for (const [name, bytes] of Object.entries(launcherFiles)) {
        const path = join(directory, name);
        try {
          await writeFile(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        await requirePrivatePath(path, env, false);
        if (!(await readFile(path)).equals(bytes)) {
          throw failure('LAUNCHER_CHANGED', 'The installed launcher does not match this bootstrap.');
        }
      }
    },
    async transact(callback) {
      await privateFolder(directory, env, true);
      try {
        await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
      } catch (error) {
        if (error.code === 'EEXIST') throw failure('INSTALLATION_BUSY', 'Another operation owns the local installation.');
        throw error;
      }
      try {
        return await callback();
      } finally {
        await unlink(lock);
      }
    },
    async remove() {
      await unlink(statePath);
    },
  };
}

export async function detectHarness(layout, { harness, agentsRoot, skillsRoot } = {}) {
  if (harness === 'claude-code' || harness === 'codex') return { kind: harness, supported: false };
  const agents = agentsRoot ?? layout.agents;
  const skills = skillsRoot ?? layout.skills;
  if ((await statIfPresent(agents))?.isDirectory()) {
    return { kind: 'openbot', supported: true, agentsRoot: await regularDirectory(agents),
      skillsRoot: await regularDirectory(skills, { allowMissing: !skillsRoot }) };
  }
  if (harness === 'openbot') return { kind: 'openbot', supported: false };
  if ((await statIfPresent(layout.claude))?.isDirectory() && (await statIfPresent(layout.codex))?.isDirectory()) {
    return { kind: 'multiple', supported: false };
  }
  if ((await statIfPresent(layout.claude))?.isDirectory()) return { kind: 'claude-code', supported: false };
  if ((await statIfPresent(layout.codex))?.isDirectory()) return { kind: 'codex', supported: false };
  return { kind: 'unknown', supported: false };
}

export async function scannerInfo(env = process.env) {
  const name = process.platform === 'win32' ? 'gitleaks.exe' : 'gitleaks';
  const candidates = env.MEMOBOT_SYNC_GITLEAKS ? [env.MEMOBOT_SYNC_GITLEAKS] :
    (env.PATH ?? '').split(delimiter).filter(isAbsolute).map(path => join(path, name));
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    const executable = await realpath(candidate).catch(() => null);
    if (!executable) continue;
    const item = await lstat(executable);
    if (!item.isFile() || item.size > 128 * 1024 * 1024) continue;
    const hash = createHash('sha256').update(await readFile(executable)).digest('hex');
    return { scanner: executable, scannerSha256: hash };
  }
  throw failure('SCANNER_REQUIRED', 'Install Gitleaks or set MEMOBOT_SYNC_GITLEAKS to its absolute path.');
}

export async function verifyScanner(settings) {
  const installed = await scannerInfo({ MEMOBOT_SYNC_GITLEAKS: settings.scanner });
  if (settings.scanner !== installed.scanner || settings.scannerSha256 !== installed.scannerSha256) {
    throw failure('SCANNER_CHANGED', 'The pinned Gitleaks executable has changed.');
  }
}

export function scheduling(time, timezone) {
  if (!clockPattern.test(time)) throw failure('INVALID_SCHEDULE', 'Use a daily time in HH:mm format.');
  try {
    return { time, timezone: new Intl.DateTimeFormat('en', { timeZone: timezone }).resolvedOptions().timeZone };
  } catch {
    throw failure('INVALID_SCHEDULE', 'Use an IANA time zone.');
  }
}

export async function regularDirectory(path, { allowMissing = false } = {}) {
  if (!isAbsolute(path)) throw failure('UNSAFE_SOURCE', 'The harness source must be an absolute, regular directory.');
  const item = await statIfPresent(path);
  if (!item && allowMissing) return resolve(path);
  if (!item?.isDirectory() || await realpath(path) !== resolve(path)) {
    throw failure('UNSAFE_SOURCE', 'The harness source must be an absolute, regular directory.');
  }
  return resolve(path);
}

async function privateFolder(path, env, root = false) {
  if (process.platform === 'win32' && root && !(await statIfPresent(path))) {
    const powershell = join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await exec(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(makeWindowsFolder, 'utf16le').toString('base64')], {
      env: { SystemRoot: env.SystemRoot, MEMOBOT_INSTALL_DIR: path }, windowsHide: true, timeout: 10_000,
    });
  } else {
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  await requirePrivatePath(path, env);
}

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function failure(code, message) {
  return new MemobotError(code, message);
}
