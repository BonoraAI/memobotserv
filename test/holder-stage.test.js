import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { readDailySnapshot, sealHolderSnapshot } from '../src/daily-stage.js';
import { MemobotError } from '../src/model.js';

const agentId = 'agent-12345678-1234-4234-8234-123456789abc';
const anotherAgentId = 'agent-12345678-1234-4234-8234-123456789abd';
const memory = 'Preferência de exemplo para um agente fictício.';
const learning = 'Aprendizado de exemplo autorizado pelo titular fictício.';
const created = '2026-01-01T00:00:00Z';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function input() {
  return {
    schemaVersion: 2, agentId,
    memories: { coverage: 'complete', entries: [{ id: 'a'.repeat(64), created, source: 'native-memory', scope: 'agent', body: memory }] },
    learnings: { coverage: 'complete', entries: [{ id: 'b'.repeat(64), created, source: 'user-correction', scope: 'agent', body: learning }] },
  };
}

async function fixtureStage(t) {
  const parent = await realpath(tmpdir());
  const stage = await mkdtemp(join(parent, 'memobot-holder-stage-'));
  t.after(async () => {
    const actual = await realpath(stage);
    assert.equal(actual, stage);
    assert.equal(dirname(actual), parent);
    assert.match(basename(actual), /^memobot-holder-stage-[a-zA-Z0-9]+$/);
    await rm(actual, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  if (process.platform === 'win32') editFixtureAcl(stage, `
$acl.SetAccessRuleProtection($true, $false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.SetAccessRule($rule)`);
  return { stage };
}

function editFixtureAcl(path, commands) {
  const systemRoot = process.env.SystemRoot;
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$path = $env:MEMOBOT_TEST_HOLDER_PATH
$acl = Get-Acl -LiteralPath $path
${commands}
Set-Acl -LiteralPath $path -AclObject $acl`;
  execFileSync(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
      env: { SystemRoot: systemRoot, MEMOBOT_TEST_HOLDER_PATH: path }, windowsHide: true,
    });
}

test('escaneia todos os documentos antes de gravar e sela exatamente os bytes revisados', async t => {
  const roots = await fixtureStage(t);
  const manifest = input();
  const reviewed = structuredClone(manifest);
  const receipt = await sealHolderSnapshot(manifest, agentId, roots, {}, async docs => {
    assert.deepEqual(await readdir(roots.stage), []);
    assert.equal(docs.length, 2);
    assert.ok(docs.some(doc => doc.content.includes(memory)));
    assert.ok(docs.some(doc => doc.content.includes(learning)));
    manifest.memories.entries[0].body = 'Alteração fictícia posterior à coleta.';
  });
  assert.equal(receipt.status, 'sealed');
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.secretScan, 'passed');
  assert.match(receipt.runId, /^daily-/);
  assert.ok(!JSON.stringify(receipt).includes(memory) && !JSON.stringify(receipt).includes(learning));
  assert.deepEqual((await readdir(dirname(receipt.snapshot))).sort(), ['seal.json', 'snapshot.json']);
  const bytes = await readFile(receipt.snapshot);
  assert.equal(sha256(bytes), receipt.manifestSha256);
  const readback = await readDailySnapshot(receipt.snapshot, roots, {});
  assert.deepEqual(readback, { input: reviewed, digest: receipt.digest, manifestSha256: receipt.manifestSha256 });
  assert.deepEqual(JSON.parse(await readFile(join(dirname(receipt.snapshot), 'seal.json'), 'utf8')), {
    schemaVersion: 1, runId: receipt.runId, digest: receipt.digest, manifestSha256: receipt.manifestSha256,
  });
});

test('rejeita titular inválido, categoria parcial com texto, entrada grande e varredura reprovada sem gravar', async t => {
  const roots = await fixtureStage(t);
  const unexpectedScan = () => assert.fail('projeção inválida chegou ao scanner');
  await assert.rejects(sealHolderSnapshot(input(), undefined, roots, {}, unexpectedScan), { code: 'INVALID_COLLECT' });
  await assert.rejects(sealHolderSnapshot(input(), anotherAgentId, roots, {}, unexpectedScan), { code: 'HOLDER_MISMATCH' });

  const partial = input();
  partial.memories.coverage = 'partial';
  await assert.rejects(sealHolderSnapshot(partial, agentId, roots, {}, unexpectedScan), error =>
    error?.code === 'INVALID_EXPORT' && !error.message.includes(memory));

  const oversized = input();
  oversized.memories.entries[0].body = 'á'.repeat(1024 * 1024);
  await assert.rejects(sealHolderSnapshot(oversized, agentId, roots, {}, unexpectedScan), { code: 'SOURCE_TOO_LARGE' });
  await assert.rejects(sealHolderSnapshot(input(), agentId, roots, {}, () => {
    throw new MemobotError('SENSITIVE_CONTENT', 'Conteúdo sintético reprovado.');
  }), { code: 'SENSITIVE_CONTENT' });
  assert.deepEqual(await readdir(roots.stage), []);
});

test('releitura rejeita troca de bytes e arquivos expostos para outros usuários', async t => {
  const roots = await fixtureStage(t);
  const manifest = input();
  manifest.learnings = { coverage: 'unavailable', entries: [] };
  const receipt = await sealHolderSnapshot(manifest, agentId, roots, {}, docs => assert.equal(docs.length, 1));
  const original = await readFile(receipt.snapshot);
  await writeFile(receipt.snapshot, Buffer.concat([original, Buffer.from('\n')]));
  await assert.rejects(readDailySnapshot(receipt.snapshot, roots, {}), { code: 'EXPORT_CONFLICT' });
  await writeFile(receipt.snapshot, original);
  if (process.platform === 'win32') editFixtureAcl(receipt.snapshot, `
$world = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$rule = [Security.AccessControl.FileSystemAccessRule]::new($world, 'Read', 'Allow')
$acl.AddAccessRule($rule)`);
  else await chmod(receipt.snapshot, 0o644);
  await assert.rejects(readDailySnapshot(receipt.snapshot, roots, {}), { code: 'UNSAFE_STAGE' });
});
