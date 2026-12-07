import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { agentIdPattern } from './agent-slug.js';
import { projectHolderSnapshot } from './holder-export.js';
import { MemobotError } from './model.js';
import { buildDailySnapshot, projectDailyRecord } from './sync-collect.js';
import { projectDailySnapshot } from './sync-export.js';
import { decodeText, readSource } from './sync-files.js';

const runPattern = /^daily-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const recordLimit = 2 * 1024 * 1024;
const stageLimit = 24 * 1024 * 1024;
const sealSchema = z.strictObject({
  schemaVersion: z.literal(1), runId: z.string().regex(runPattern),
  digest: z.string().regex(/^[a-f0-9]{64}$/), manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
});

const checkWindowsAcl = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$sidType = [Security.Principal.SecurityIdentifier]
$caller = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$allowed = @($caller, 'S-1-5-18', 'S-1-5-32-544')
if ($env:MEMOBOT_DAILY_TRUSTED_SID) { $allowed += $env:MEMOBOT_DAILY_TRUSTED_SID }
if ($env:MEMOBOT_ACL_REJECT_REPARSE -eq '1') {
  $candidate = $env:MEMOBOT_ACL_DIRECTORY
  while ($candidate) {
    if ([IO.File]::GetAttributes($candidate) -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
    $candidate = [IO.Path]::GetDirectoryName($candidate)
  }
}
$acl = Get-Acl -LiteralPath $env:MEMOBOT_ACL_DIRECTORY
if ($env:MEMOBOT_ACL_REQUIRE_PROTECTED -eq '1' -and !$acl.AreAccessRulesProtected) { exit 1 }
$raw = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
if ($null -eq $raw.DiscretionaryAcl -or $raw.DiscretionaryAcl.Count -eq 0) { exit 1 }
if ($acl.GetOwner($sidType).Value -notin $allowed) { exit 1 }
$readable = $false
$children = $false
foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
  if ($rule.AccessControlType -ne 'Allow') { continue }
  if ($rule.IdentityReference.Value -notin $allowed) { exit 1 }
  if ($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::ReadData) {
    if (-not ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { $readable = $true }
    if (($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -and
        ($rule.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit)) { $children = $true }
  }
}
if (!$readable -or ($env:MEMOBOT_ACL_IS_DIRECTORY -eq '1' -and !$children)) { exit 1 }`;
const execFileAsync = promisify(execFile);

export function dailyRoots(env) {
  const home = homedir();
  return {
    stage: absolute(env.MEMOBOT_DAILY_STAGE_ROOT ?? join(home, '.memobotserv', 'stage')),
    agents: absolute(env.MEMOBOT_DAILY_AGENTS_ROOT ?? env.MEMOBOT_AGENTS_ROOT ?? join(home, 'OpenBot', 'Agents')),
    skills: absolute(env.MEMOBOT_DAILY_SKILLS_ROOT ?? env.MEMOBOT_SKILLS_ROOT ?? join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'OpenBot', 'local-skills')),
  };
}

export async function beginDaily(roots, env) {
  await requirePrivatePath(roots.stage, env);
  const runId = `daily-${randomUUID()}`;
  const directory = join(roots.stage, runId);
  await mkdir(directory, { mode: 0o700 });
  await requirePrivatePath(directory, env);
  return { status: 'collecting', runId };
}

export async function recordDaily(runId, value, roots, env) {
  const record = projectDailyRecord(value);
  return withRun(runId, roots, env, async directory => {
    const files = new Set(await readdir(directory));
    if (files.has('snapshot.json') || files.has('seal.json')) invalidState();
    const ready = files.has('agents.json') && files.has('catalog.json');
    const closing = files.has('agents-end.json') || files.has('catalog-end.json');
    const initialRecord = record.kind === 'agents' || record.kind === 'catalog';
    const closingRecord = record.kind === 'agents-end' || record.kind === 'catalog-end';
    if ((!initialRecord && !ready) || (closing && !closingRecord)) invalidState();
    const filename = recordFilename(record);
    if (files.has(filename)) invalidState();
    await writeFile(join(directory, filename), jsonBytes(record), { flag: 'wx', mode: 0o600 });
    return { status: 'recorded', runId, kind: record.kind };
  });
}

export async function sealDaily(runId, roots, env, scan) {
  return withRun(runId, roots, env, async directory => {
    if (!(await readdir(directory)).includes('agents-end.json')) invalidState();
    const manifest = await buildDailySnapshot(await readRecords(runId, roots), roots);
    const projection = await projectDailySnapshot(manifest, roots);
    await scan(projection.documents);
    return writeSeal(runId, directory, jsonBytes(manifest), projection, env);
  });
}

export async function sealHolderSnapshot(input, ownerAgentId, roots, env, scan) {
  if (typeof ownerAgentId !== 'string' || !agentIdPattern.test(ownerAgentId)) {
    throw new MemobotError('INVALID_COLLECT', 'A coleta do titular exige um identificador de agente válido.');
  }
  const bytes = Buffer.from(JSON.stringify(input) ?? '');
  requireHolderSize(bytes);
  const projection = projectHolderSnapshot(parseJson(bytes), ownerAgentId);
  await scan(projection.documents);
  const { runId } = await beginDaily(roots, env);
  return withRun(runId, roots, env, directory => writeSeal(runId, directory, bytes, projection, env));
}

async function writeSeal(runId, directory, bytes, projection, env) {
  const seal = { schemaVersion: 1, runId, digest: projection.digest, manifestSha256: hash(bytes) };
  const snapshot = join(directory, 'snapshot.json');
  const sealPath = join(directory, 'seal.json');
  await writeFile(snapshot, bytes, { flag: 'wx', mode: 0o600 });
  await writeFile(sealPath, jsonBytes(seal), { flag: 'wx', mode: 0o600 });
  await requirePrivatePath(snapshot, env, false);
  await requirePrivatePath(sealPath, env, false);
  return { status: 'sealed', ...seal, snapshot, counts: projection.counts, secretScan: 'passed' };
}

export async function readDailySnapshot(path, roots, env) {
  const manifestPath = resolve(path);
  const directory = dirname(manifestPath);
  const runId = basename(directory);
  if (!runPattern.test(runId) || manifestPath !== join(roots.stage, runId, 'snapshot.json')) invalidState();
  await requirePrivatePath(roots.stage, env);
  await requirePrivatePath(directory, env);
  await requirePrivatePath(join(directory, 'seal.json'), env, false);
  await requirePrivatePath(manifestPath, env, false);
  const seal = sealSchema.safeParse(await readJson(runId, 'seal.json', roots));
  const bytes = await readSource(roots.stage, [runId, 'snapshot.json'], stageLimit);
  if (!seal.success || seal.data.runId !== runId || !bytes || hash(bytes) !== seal.data.manifestSha256) {
    throw new MemobotError('EXPORT_CONFLICT', 'O manifesto da rodada diária diverge do recibo local.');
  }
  const input = parseJson(bytes);
  if (input?.schemaVersion === 2) requireHolderSize(bytes);
  return { input, digest: seal.data.digest, manifestSha256: seal.data.manifestSha256 };
}

function requireHolderSize(bytes) {
  if (bytes.length > recordLimit) {
    throw new MemobotError('SOURCE_TOO_LARGE', 'O snapshot do titular excede o limite de 2 MiB.');
  }
}

async function readRecords(runId, roots) {
  const files = await readdir(join(roots.stage, runId));
  const body = files.filter(name => name.startsWith('profile-') || name.startsWith('skill-')).sort();
  const ordered = ['agents.json', 'catalog.json', ...body, 'agents-end.json', 'catalog-end.json'];
  if (files.length !== ordered.length + 1 || ordered.length > 5100) invalidState();
  const records = [];
  let totalBytes = 0;
  for (const file of ordered) {
    const bytes = await readSource(roots.stage, [runId, file], recordLimit);
    if (!bytes) invalidState();
    totalBytes += bytes.length;
    if (totalBytes > stageLimit) throw new MemobotError('SOURCE_TOO_LARGE', 'A coleta diária excede o limite local.');
    const record = projectDailyRecord(parseJson(bytes));
    if (recordFilename(record) !== file) invalidState();
    records.push(record);
  }
  return records;
}

async function withRun(runId, roots, env, work) {
  if (!runPattern.test(runId ?? '')) invalidState();
  const directory = join(roots.stage, runId);
  await requirePrivatePath(roots.stage, env);
  await requirePrivatePath(directory, env);
  const lock = join(directory, 'working.lock');
  try {
    await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code === 'EEXIST') invalidState();
    throw error;
  }
  try {
    return await work(directory);
  } finally {
    await unlink(lock);
  }
}

export async function requirePrivatePath(path, env, directory = true, { rejectReparse = false, protectedAcl = false } = {}) {
  try {
    const stats = await lstat(path);
    if (!(directory ? stats.isDirectory() : stats.isFile()) || await realpath(path) !== path) throw new Error();
    if (process.platform !== 'win32') {
      if (stats.mode & 0o077) throw new Error();
      return;
    }
    if (env.MEMOBOT_DAILY_TRUSTED_SID && !/^S-\d+(?:-\d+)+$/.test(env.MEMOBOT_DAILY_TRUSTED_SID)) throw new Error();
    const system = env.SystemRoot ?? process.env.SystemRoot;
    const powershell = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await execFileAsync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(checkWindowsAcl, 'utf16le').toString('base64')], {
      env: { SystemRoot: system, MEMOBOT_ACL_DIRECTORY: path, MEMOBOT_ACL_IS_DIRECTORY: directory ? '1' : '0',
        MEMOBOT_ACL_REJECT_REPARSE: rejectReparse ? '1' : '0',
        MEMOBOT_ACL_REQUIRE_PROTECTED: protectedAcl ? '1' : '0',
        MEMOBOT_DAILY_TRUSTED_SID: env.MEMOBOT_DAILY_TRUSTED_SID ?? '' },
      timeout: 10_000, windowsHide: true,
    });
  } catch {
    throw new MemobotError('UNSAFE_STAGE', 'Os arquivos e diretórios da coleta diária devem ser regulares e ter acesso restrito.');
  }
}

function recordFilename({ kind, data }) {
  if (kind === 'profile') return `profile-${data.id}.json`;
  if (kind === 'skill') return `skill-${data.id}-${data.version}.json`;
  return `${kind}.json`;
}

async function readJson(runId, name, roots) {
  const bytes = await readSource(roots.stage, [runId, name], recordLimit);
  if (!bytes) invalidState();
  return parseJson(bytes);
}

export function parseJson(bytes) {
  try {
    return JSON.parse(decodeText(bytes));
  } catch {
    throw new MemobotError('INVALID_COLLECT', 'A entrada da coleta deve ser JSON UTF-8.');
  }
}

function absolute(path) {
  if (!isAbsolute(path)) throw new MemobotError('CONFIG_ERROR', 'Os diretórios da coleta diária devem usar caminhos absolutos.');
  return resolve(path);
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function jsonBytes(value) {
  return Buffer.from(JSON.stringify(value) + '\n');
}

function invalidState() {
  throw new MemobotError('INCOMPLETE_EXPORT', 'A rodada diária está incompleta, repetida ou fora da ordem da coleta.');
}
