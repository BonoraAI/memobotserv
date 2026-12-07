import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { beginDaily, readDailySnapshot, recordDaily, sealDaily } from '../src/daily-stage.js';
import { GitHub } from '../src/github.js';
import { pathFor, validateContent } from '../src/model.js';
import { buildDailySnapshot, projectDailyRecord } from '../src/sync-collect.js';
import { projectSnapshot } from '../src/sync-export.js';
import { runSync } from '../src/sync-run.js';
import { FakeGitHub, settings } from './mock-github.js';
import { createOpenBotSkillRoot } from './openbot-skill-fixtures.js';

const fixture = new URL('./fixtures/', import.meta.url);
const roots = { agents: fileURLToPath(new URL('openbot-agents/', fixture)) };
test.before(async t => { roots.skills = await createOpenBotSkillRoot(t); });
const snapshot = JSON.parse(readFileSync(new URL('openbot-snapshot.json', fixture), 'utf8'));
const [agent] = snapshot.agents;
const [installation] = agent.skills;
const [published] = snapshot.publishedSkills;
const anotherAgentId = 'agent-12345678-1234-4234-8234-123456789abd';
const anotherSkillId = 'local-skill-12345678-1234-4234-8234-123456789abd';

const envelope = (kind, data) => ({ kind, data });

function records() {
  const agents = { agents: [{ id: agent.id, status: 'working' }], source: 'fixture' };
  const catalog = [{ id: published.skillId, slug: published.slug, version: published.version, body: 'não preservar' }];
  const profile = {
    id: agent.id,
    ...agent.profile,
    runtimeSettings: { name: 'não preservar' },
    skills: [
      { origin: 'local', skillId: installation.skillId, installedVersion: installation.version, enabled: false,
        name: 'Rótulo que não fornece o slug' },
      { origin: 'global', skillId: 'outra-skill', enabled: true, name: 'não preservar' },
    ],
  };
  const skills = snapshot.skillManifests.map(({ skillId, version, files }) => ({
    id: skillId, slug: published.slug, version, files: [...files],
    archivePath: join(roots.skills, skillId, String(version), 'bundle.zip'), body: 'não preservar',
  }));
  return [envelope('agents', agents), envelope('catalog', catalog), envelope('profile', profile),
    ...skills.map(detail => envelope('skill', detail)), ...structuredClone([
      envelope('agents-end', agents), envelope('catalog-end', catalog),
    ])];
}

test('projeta somente os campos oficiais de cada registro e aceita sua própria saída', () => {
  const [agents, catalog, profile, firstSkill] = records().map(projectDailyRecord);
  assert.deepEqual(agents.data, { agents: [{ id: agent.id }] });
  assert.deepEqual(catalog.data, [{ id: published.skillId, slug: published.slug, version: published.version }]);
  assert.deepEqual(profile.data, { id: agent.id, ...agent.profile, skills: [{ origin: 'local',
    skillId: installation.skillId, installedVersion: installation.version, enabled: false }] });
  assert.deepEqual(Object.keys(firstSkill.data), ['id', 'slug', 'version', 'files', 'archivePath']);
  assert.deepEqual(projectDailyRecord(firstSkill), firstSkill);
});

test('compõe o manifesto v1 com hashes dos ZIPs oficiais e inclui a revisão instalada desabilitada', async () => {
  const manifest = await buildDailySnapshot(records(), roots);
  assert.deepEqual(manifest, {
    ...snapshot,
    agents: [{ ...agent, memories: null, learnings: null }],
  });
  const projected = await projectSnapshot(manifest, roots);
  assert.equal(projected.counts.skills, 1);
  assert.equal(projected.counts.publishedSkills, 1);
});

test('ordena um lote da mesma forma apesar da ordem dos inventários, perfis, revisões e arquivos', async () => {
  const sequence = records();
  sequence[0].data.agents.push({ id: anotherAgentId });
  sequence.at(-2).data.agents.unshift({ id: anotherAgentId });
  sequence.splice(3, 0, envelope('profile', { id: anotherAgentId, name: 'Outro', title: '', skills: [] }));
  const [agents, catalog, ...remaining] = sequence;
  const [agentsEnd, catalogEnd] = remaining.splice(-2);
  const unordered = [catalog, agents, ...remaining.reverse(), catalogEnd, agentsEnd];
  const first = await buildDailySnapshot(sequence, roots);
  unordered.find(record => record.kind === 'skill').data.files.reverse();
  assert.deepEqual(await buildDailySnapshot(unordered, roots), first);
  assert.deepEqual(first.activeAgentIds, [agent.id, anotherAgentId]);
});

test('aceita inventários vazios de skills quando todos os perfis foram lidos', async () => {
  const input = records().filter(({ kind }) => kind !== 'skill');
  const [, catalog, profile, , catalogEnd] = input;
  catalog.data = [];
  catalogEnd.data = [];
  profile.data.skills.shift();
  const manifest = await buildDailySnapshot(input, roots);
  assert.deepEqual(manifest.agents[0].skills, []);
  assert.deepEqual(manifest.publishedSkills, []);
  assert.deepEqual(manifest.skillManifests, []);
});

test('impede registros, inventários, perfis e revisões inválidos ou incompletos', async t => {
  const cases = [
    ['campo extra no envelope', 'INVALID_COLLECT', input => { input[0].other = true; }],
    ['kind desconhecido', 'INVALID_COLLECT', input => { input[2].kind = 'memory'; }],
    ['catálogo malformado', 'INVALID_COLLECT', input => { input[1].data = {}; }],
    ['vínculo local sem versão instalada', 'INVALID_COLLECT', input => { delete input[2].data.skills[0].installedVersion; }],
    ['lista de arquivos duplicada', 'INVALID_COLLECT', input => { input[3].data.files.push('skill.md'); }],
    ['lista de arquivos sem o SKILL.md', 'INVALID_COLLECT', input => { input[3].data.files.shift(); }],
    ['inventário de abertura duplicado', 'INCONSISTENT_COLLECT', input => { input[0].data.agents.push({ id: agent.id }); }],
    ['catálogo de abertura duplicado', 'INCONSISTENT_COLLECT', input => { input[1].data.push(input[1].data[0]); }],
    ['agentes diferentes no fechamento', 'INCONSISTENT_COLLECT', input => { input.at(-2).data.agents[0].id = anotherAgentId; }],
    ['versão publicada mudou', 'INCONSISTENT_COLLECT', input => { input.at(-1).data[0].version += 1; }],
    ['slug publicado mudou', 'INCONSISTENT_COLLECT', input => { input.at(-1).data[0].slug = 'outro'; }],
    ['perfil duplicado', 'INCONSISTENT_COLLECT', input => { input.splice(2, 0, input[2]); }],
    ['perfil ausente', 'INCONSISTENT_COLLECT', input => { input.splice(2, 1); }],
    ['perfil inesperado', 'INCONSISTENT_COLLECT', input => { input[2].data.id = anotherAgentId; }],
    ['vínculo duplicado', 'INCONSISTENT_COLLECT', input => { input[2].data.skills.push(input[2].data.skills[0]); }],
    ['revisão instalada ausente', 'INCONSISTENT_COLLECT', input => { input.splice(3, 1); }],
    ['revisão publicada ausente', 'INCONSISTENT_COLLECT', input => { input.splice(4, 1); }],
    ['revisão publicada com slug divergente', 'INCONSISTENT_COLLECT', input => { input[4].data.slug = 'outro'; }],
    ['revisão duplicada', 'INCONSISTENT_COLLECT', input => { input.splice(3, 0, input[3]); }],
    ['revisão inesperada', 'INCONSISTENT_COLLECT', input => {
      input.splice(4, 0, envelope('skill', { ...input[3].data, id: anotherSkillId }));
    }],
    ['inventário de fechamento ausente', 'INCONSISTENT_COLLECT', input => { input.pop(); }],
    ['inventário de fechamento fora do fim', 'INCONSISTENT_COLLECT', input => { input.splice(2, 0, input.pop()); }],
    ['caminho oficial de uma revisão diferente', 'UNSAFE_SOURCE', input => { input[3].data.archivePath = input[4].data.archivePath; }],
  ];
  for (const [name, code, mutate] of cases) {
    await t.test(name, async () => {
      const input = records();
      mutate(input);
      await assert.rejects(buildDailySnapshot(input, roots), { code });
    });
  }
});

test('rejeita quando falta o arquivo no caminho oficial', async () => {
  const input = records();
  const missingRoot = join(roots.skills, 'diretorio-ficticio-ausente');
  for (const { data } of input.filter(record => record.kind === 'skill')) {
    data.archivePath = join(missingRoot, data.id, String(data.version), 'bundle.zip');
  }
  await assert.rejects(buildDailySnapshot(input, { ...roots, skills: missingRoot }), { code: 'INCONSISTENT_COLLECT' });
});

async function privateTestStage(t) {
  const parent = await realpath(tmpdir());
  const stage = await mkdtemp(join(parent, 'memobot-daily-test-'));
  t.after(async () => {
    assert.equal(await realpath(stage), stage);
    assert.equal(dirname(stage), parent);
    assert.ok(basename(stage).startsWith('memobot-daily-test-'));
    await rm(stage, { recursive: true });
  });
  if (process.platform === 'win32') {
    setTestAcl(stage, `
$acl.SetAccessRuleProtection($true, $false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.SetAccessRule($rule)`);
  }
  return { ...roots, stage };
}

function setTestAcl(path, commands) {
  const systemRoot = process.env.SystemRoot;
  const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$path = $env:MEMOBOT_TEST_STAGE
$acl = Get-Acl -LiteralPath $path
${commands}
Set-Acl -LiteralPath $path -AclObject $acl`;
  execFileSync(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { env: { SystemRoot: systemRoot, MEMOBOT_TEST_STAGE: path }, windowsHide: true });
}

test('selagem local verifica cobertura, descarta campos extras e fixa os bytes do manifesto', async t => {
  const collectionRoots = await privateTestStage(t);
  const { runId } = await beginDaily(collectionRoots, {});
  const input = records();
  await assert.rejects(recordDaily(runId, input[2], collectionRoots, {}), { code: 'INCOMPLETE_EXPORT' });
  await assert.rejects(sealDaily(runId, collectionRoots, {}, () => assert.fail('coleta incompleta')), { code: 'INCOMPLETE_EXPORT' });
  for (const record of input) await recordDaily(runId, record, collectionRoots, {});
  const profile = await readFile(join(collectionRoots.stage, runId, `profile-${agent.id}.json`), 'utf8');
  assert.ok(!profile.includes('não preservar'));
  await assert.rejects(sealDaily(runId, { ...collectionRoots, agents: join(collectionRoots.stage, 'agentes-ausentes') }, {},
    () => assert.fail('instruções ausentes')), { code: 'INCOMPLETE_EXPORT' });
  await assert.rejects(sealDaily(runId, collectionRoots, {}, () => { throw new Error('falha fictícia do scanner'); }), /falha fictícia/);
  await assert.rejects(readFile(join(collectionRoots.stage, runId, 'snapshot.json')), { code: 'ENOENT' });
  const receipt = await sealDaily(runId, collectionRoots, {}, docs => assert.equal(docs.length, 7));
  const sealed = await readDailySnapshot(receipt.snapshot, collectionRoots, {});
  assert.equal(sealed.digest, receipt.digest);
  assert.equal(sealed.manifestSha256, receipt.manifestSha256);
  assert.equal(sealed.input.agents[0].memories, null);
  if (process.env.MEMOBOT_SYNC_GITLEAKS) {
    const output = execFileSync(process.execPath, [fileURLToPath(new URL('../src/sync.js', import.meta.url)),
      '--dry-run', '--offline', '--daily', '--snapshot', receipt.snapshot, '--expected-manifest', receipt.manifestSha256,
      '--expected-digest', receipt.digest], {
      encoding: 'utf8', env: {
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        MEMOBOT_SYNC_GITLEAKS: process.env.MEMOBOT_SYNC_GITLEAKS,
        MEMOBOT_DAILY_STAGE_ROOT: collectionRoots.stage,
        MEMOBOT_DAILY_AGENTS_ROOT: collectionRoots.agents,
        MEMOBOT_DAILY_SKILLS_ROOT: collectionRoots.skills,
      },
    });
    const result = JSON.parse(output);
    assert.equal(result.status, 'offline-preview');
    assert.equal(result.manifestSha256, receipt.manifestSha256);
    assert.equal(result.digest, receipt.digest);
  }
  await assert.rejects(recordDaily(runId, input[2], collectionRoots, {}), { code: 'INCOMPLETE_EXPORT' });
  await writeFile(receipt.snapshot, JSON.stringify({ ...sealed.input, agents: [] }));
  await assert.rejects(readDailySnapshot(receipt.snapshot, collectionRoots, {}), { code: 'EXPORT_CONFLICT' });
  if (process.platform === 'win32') {
    setTestAcl(receipt.snapshot, `
$world = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$rule = [Security.AccessControl.FileSystemAccessRule]::new($world, 'Read', 'Allow')
$acl.AddAccessRule($rule)`);
  } else {
    await chmod(receipt.snapshot, 0o644);
  }
  await assert.rejects(readDailySnapshot(receipt.snapshot, collectionRoots, {}), { code: 'UNSAFE_STAGE' });
});

test('rodada diária completa não grava de novo e cobertura incompleta falha antes de acessar o GitHub', async () => {
  const manifest = await buildDailySnapshot(records(), roots);
  const remote = new FakeGitHub();
  const scan = () => {};
  const github = new GitHub(settings, remote.fetch, scan);
  const options = { input: manifest, roots, github, scan, daily: true };
  const preview = await runSync({ ...options, dryRun: true });
  const first = await runSync({ ...options, expectedHead: preview.head, expectedBatch: preview.batchDigest });
  assert.equal(first.status, 'committed');
  const next = await runSync({ ...options, dryRun: true });
  assert.deepEqual(next.plan, []);
  const again = await runSync({ ...options, expectedHead: next.head, expectedBatch: next.batchDigest });
  assert.equal(again.status, 'unchanged');
  assert.equal(again.head, first.head);
  assert.equal(remote.mutationCalls, 1);
  assert.ok(remote.commits.get(remote.head).files['agents/outro/memories/privado.md']);
  const incomplete = structuredClone(manifest);
  incomplete.agents[0].skills = null;
  const forbidden = { ensurePrivate: () => assert.fail('acesso remoto com cobertura incompleta') };
  await assert.rejects(runSync({ ...options, input: incomplete, github: forbidden, dryRun: true }), { code: 'INCOMPLETE_EXPORT' });
  await assert.rejects(runSync({ ...options, input: snapshot, github: forbidden, dryRun: true }), { code: 'INCOMPLETE_EXPORT' });
});

test('valida nomes legados equivalentes sem tocar nos bytes e recusa nomes ambíguos', () => {
  const doc = pathFor(agent.id, 'skill', 'tarefas-por-webhook-papermarketing');
  const original = '\uFEFF---\r\nname: Tarefas por webhook PaperMarketing\r\ndescription: Teste.\r\n---\r\nTexto.\r\n';
  assert.equal(validateContent(doc, original, agent.id), original);
  assert.throws(() => validateContent(doc, original.replace('por webhook', 'por/webhook'), agent.id), { code: 'INVALID_CONTENT' });
  assert.throws(() => validateContent(doc, original.replace('description:', 'name: outra\r\ndescription:'), agent.id), { code: 'INVALID_CONTENT' });
});
