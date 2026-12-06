import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createOpenBotAdapter, routineFingerprint, routineInstruction } from '../src/harness/openbot.js';
import { buildDailySnapshot } from '../src/sync-collect.js';
import { launcherDescriptor } from '../src/install-runtime.js';
import { createOpenBotSkillRoot } from './openbot-skill-fixtures.js';

const agentId = 'agent-12345678-1234-4234-8234-123456789abc';
const secondAgentId = 'agent-12345678-1234-4234-8234-123456789abd';
const skillId = 'local-skill-12345678-1234-4234-8234-123456789abc';
const skillSlug = 'revisar-relatorios';
let skills;
test.before(async t => { skills = await createOpenBotSkillRoot(t); });
const fixtureRoutineId = 'routine-ficticia';
const launcher = {
  executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  prefixArgs: ['-NoProfile', '-NoLogo', '-File', 'C:\\Dados Ficticios\\runtime\\runtime-caller.ps1'],
};
const posixLauncher = {
  executable: '/bin/sh',
  prefixArgs: ['/home/ficticio/runtime local/runtime-caller.sh'],
};
const spec = {
  agentId,
  name: 'Backup fictício',
  instruction: 'Primeira linha.\r\nSegunda linha.',
  schedule: { kind: 'daily', time: '09:00' },
  timezone: 'UTC',
};
const normalizedInstruction = 'Primeira linha.\nSegunda linha.';

function inventoryClient(overrides = {}) {
  const calls = [];
  const agent = id => ({
    id,
    name: 'Agente fictício',
    title: 'Teste',
    skills: [
      { origin: 'local', skillId, installedVersion: 1, enabled: false },
      { origin: 'marketplace', skillId: 'skill-de-fornecedor-ficticio' },
    ],
    unrelatedProfileData: 'ignore dados que não pertencem ao manifesto',
  });
  const handlers = {
    list_agents: () => ({ agents: [{ id: agentId }, { id: secondAgentId }] }),
    list_local_skills: () => [{ id: skillId, slug: skillSlug, version: 2, description: 'ignore' }],
    read_agent: ({ agentId }) => agent(agentId),
    read_local_skill: ({ revision }) => ({
      id: skillId, slug: skillSlug, version: revision, files: ['SKILL.md', 'referencias/lista.md'],
      archivePath: join(skills, skillId, String(revision), 'bundle.zip'), instructions: 'não incluir',
    }),
    ...overrides,
  };
  return {
    calls,
    client: { async call(name, args) {
      calls.push([name, args]);
      assert.ok(name.startsWith('openbot.'));
      return handlers[name.slice('openbot.'.length)](args);
    } },
  };
}

test('coleta com os contratos oficiais, deduplica revisões e projeta o manifesto v1', async () => {
  const { calls, client } = inventoryClient();
  const records = [];
  await createOpenBotAdapter(client).collectRecords(record => records.push(record));
  assert.deepEqual(records.map(record => record.kind),
    ['agents', 'catalog', 'profile', 'profile', 'skill', 'skill', 'agents-end', 'catalog-end']);
  assert.deepEqual(records[2].data.skills, [{ origin: 'local', skillId, installedVersion: 1, enabled: false }]);
  assert.equal(records[2].data.unrelatedProfileData, undefined);
  assert.equal(records[4].data.instructions, undefined);
  assert.deepEqual(calls.filter(([tool]) => tool === 'openbot.read_local_skill').map(([, args]) => args),
    [{ skillId, revision: 2 }, { skillId, revision: 1 }]);

  const manifest = await buildDailySnapshot(records, { skills });
  assert.deepEqual(manifest.activeAgentIds, [agentId, secondAgentId]);
  assert.deepEqual(manifest.publishedSkills, [{ skillId, slug: skillSlug, version: 2 }]);
  assert.deepEqual(manifest.skillManifests.map(skill => skill.version), [1, 2]);
  assert.ok(manifest.agents.every(agent => agent.memories === null && agent.learnings === null));
});

test('interrompe coleta em catálogo parcial, vínculo indisponível ou resposta de outro agente', async () => {
  for (const [overrides, code] of [
    [{ list_local_skills: () => ({ skills: [], unreadable: [{ skillId }] }) }, 'OPENBOT_CATALOG_INCOMPLETE'],
    [{ read_agent: () => ({ id: agentId, skillsError: 'não divulgar' }) }, 'OPENBOT_RESPONSE_INVALID'],
    [{ read_agent: () => ({ id: secondAgentId, name: 'Agente fictício', title: '', skills: [] }) }, 'OPENBOT_RESPONSE_INVALID'],
  ]) {
    const { client } = inventoryClient(overrides);
    const records = [];
    await assert.rejects(createOpenBotAdapter(client).collectRecords(record => records.push(record)), { code });
    assert.ok(records.every(record => !record.kind.endsWith('-end')));
  }
});

test('recusa revisão diferente daquela solicitada e usa erros sanitizados do cliente', async () => {
  const { client } = inventoryClient({
    read_local_skill: () => ({ id: skillId, slug: skillSlug, version: 1, files: ['SKILL.md'], archivePath: 'fictício' }),
  });
  await assert.rejects(createOpenBotAdapter(client).collectRecords(() => {}), { code: 'OPENBOT_RESPONSE_INVALID' });
  const denied = { call: async () => ({ isError: true, content: [{ type: 'text', text: 'não divulgar' }] }) };
  await assert.rejects(createOpenBotAdapter(denied).collectRecords(() => {}),
    error => error.code === 'OPENBOT_TOOL_FAILED' && !error.message.includes('não divulgar'));
});

function routineClient() {
  const calls = [];
  const rows = new Map();
  const webhooks = [];
  return {
    calls, rows, webhooks,
    client: { async call(name, args) {
      calls.push([name, args]);
      assert.equal(args.agentId, agentId);
      let result;
      switch (name) {
        case 'openbot.list_routines':
          result = {
            routines: [...rows.values()].filter(routine => !args.routineId || routine.id === args.routineId),
            webhookRoutines: webhooks.filter(routine => !args.routineId || routine.id === args.routineId),
          };
          break;
        case 'openbot.create_routine': {
          const { schedule, ...fields } = args;
          result = { ...fields, id: fixtureRoutineId, trigger: { kind: 'schedule', schedule } };
          rows.set(result.id, structuredClone(result));
          break;
        }
        case 'openbot.update_routine':
          assert.deepEqual(args, { agentId, routineId: fixtureRoutineId, active: true });
          result = { ...rows.get(args.routineId), active: true };
          rows.set(result.id, structuredClone(result));
          break;
        case 'openbot.delete_routine':
          rows.delete(args.routineId);
          result = { deleted: true, agentId: args.agentId, routineId: args.routineId };
          break;
        default:
          assert.fail('ferramenta não prevista');
      }
      return { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] };
    } },
  };
}

test('cria rotina inativa, relê estado, reutiliza só recibo próprio e desfaz pelo ID', async () => {
  const { calls, client, rows } = routineClient();
  const adapter = createOpenBotAdapter(client);
  const receipt = await adapter.createRoutine(spec, undefined, launcher);
  const instruction = routineInstruction(normalizedInstruction, launcher);
  const fingerprint = createHash('sha256').update(instruction).digest('hex');
  assert.equal(routineFingerprint(routineInstruction(spec.instruction, launcher)), fingerprint);
  assert.deepEqual(receipt, { agentId, routineId: fixtureRoutineId, name: spec.name, fingerprint });
  assert.deepEqual(calls.slice(0, 3), [
    ['openbot.list_routines', { agentId }],
    ['openbot.create_routine', { ...spec, instruction, active: false }],
    ['openbot.list_routines', { agentId, routineId: fixtureRoutineId }],
  ]);
  assert.equal(rows.get(fixtureRoutineId).active, false);
  assert.deepEqual(await adapter.createRoutine(spec, receipt, launcher), receipt);
  await assert.rejects(adapter.createRoutine(spec, undefined, launcher), { code: 'OPENBOT_ROUTINE_CONFLICT' });
  assert.deepEqual(await adapter.deleteOwnRoutine(receipt), { status: 'deleted', agentId, routineId: fixtureRoutineId });
  assert.deepEqual(await adapter.deleteOwnRoutine(receipt), { status: 'absent', agentId, routineId: fixtureRoutineId });
  assert.equal(calls.filter(([tool]) => tool === 'openbot.create_routine').length, 1);
  assert.deepEqual(calls.filter(([tool]) => tool === 'openbot.delete_routine'),
    [['openbot.delete_routine', { agentId, routineId: fixtureRoutineId }]]);
});

test('protege rotina alterada e nunca confunde rotina agendada com webhook', async () => {
  const { calls, client, rows, webhooks } = routineClient();
  const adapter = createOpenBotAdapter(client);
  webhooks.push({ id: 'webhook-ficticio', name: spec.name.toUpperCase() });
  await assert.rejects(adapter.createRoutine(spec, undefined, launcher), { code: 'OPENBOT_ROUTINE_CONFLICT' });
  webhooks.pop();
  const receipt = await adapter.createRoutine(spec, undefined, launcher);
  rows.get(receipt.routineId).instruction = 'Mudança feita pelo titular.';
  await assert.rejects(adapter.deleteOwnRoutine(receipt), { code: 'OPENBOT_ROUTINE_CONFLICT' });
  rows.delete(receipt.routineId);
  webhooks.push({ id: receipt.routineId, name: receipt.name });
  await assert.rejects(adapter.deleteOwnRoutine(receipt), { code: 'OPENBOT_ROUTINE_CONFLICT' });
  assert.equal(calls.filter(([tool]) => tool === 'openbot.delete_routine').length, 0);
});


test('ativa apenas por chamada explícita no escopo próprio e confirma a rotina', async () => {
  const { calls, client, rows } = routineClient();
  const adapter = createOpenBotAdapter(client);
  const receipt = await adapter.createRoutine(spec, undefined, launcher);
  assert.equal(rows.get(receipt.routineId).active, false);
  assert.deepEqual(await adapter.activateOwnRoutine(receipt), receipt);
  assert.deepEqual(await adapter.activateOwnRoutine(receipt), receipt);
  assert.equal(rows.get(receipt.routineId).active, true);
  assert.deepEqual(calls.filter(([tool]) => tool === 'openbot.update_routine'),
    [['openbot.update_routine', { agentId, routineId: fixtureRoutineId, active: true }]]);
});

test('usa launcher fixo no ciclo de instalação e mantém o recibo após troca de versão ativa', async () => {
  const skill = await readFile(new URL('../templates/openbot/SKILL.md', import.meta.url), 'utf8');
  assert.doesNotMatch(skill, /\bnpx\b|github:BonoraAI\/memobotserv/);
  assert.ok(skill.includes('[...launcher.prefixArgs, ...args]'));
  assert.ok(skill.includes('DPAPI CurrentUser'));
  assert.ok(skill.includes('Keychain'));
  assert.ok(skill.includes('Secret Service'));
  assert.doesNotMatch(skill, /MEMOBOT_GITHUB_TOKEN|launcher\.cjs/);
  assert.ok(skill.includes('["sync","--snapshot",snapshot,"--manifest-sha256",manifestSha256,"--digest",digest,"--run"]'));
  assert.ok(skill.includes('previewRequired: false'));

  const completedSpec = { ...spec, instruction: routineInstruction(spec.instruction, launcher) };
  const { calls, client } = routineClient();
  const adapter = createOpenBotAdapter(client);
  const before = { activeVersion: 'versao-ficticia-1', launcher, spec: completedSpec };
  const receipt = await adapter.createRoutine(before.spec, undefined, before.launcher);

  // An explicit upgrade changes installed engine metadata, while the invocation stays fixed.
  const after = { ...before, activeVersion: 'versao-ficticia-2' };
  assert.ok(completedSpec.instruction.includes(JSON.stringify(launcher)));
  assert.ok(completedSpec.instruction.includes('arguments array containing prefixArgs'));
  assert.doesNotMatch(completedSpec.instruction, /versao-ficticia-|\bnpx\b/);
  assert.equal(routineInstruction(completedSpec.instruction), completedSpec.instruction);
  assert.deepEqual(await adapter.createRoutine(after.spec, receipt, after.launcher), receipt);
  assert.equal(calls.filter(([tool]) => tool === 'openbot.create_routine').length, 1);
  assert.equal(calls.filter(([tool]) => tool === 'openbot.update_routine').length, 0);
});

test('usa chamador POSIX fixo e registra a rotina com os argumentos aprovados', async () => {
  const { calls, client } = routineClient();
  const adapter = createOpenBotAdapter(client);
  const instruction = routineInstruction(spec.instruction, posixLauncher);
  assert.ok(instruction.includes(JSON.stringify(posixLauncher)));
  const receipt = await adapter.createRoutine({ ...spec, instruction });
  assert.equal(receipt.fingerprint, routineFingerprint(instruction));
  assert.equal(calls.find(([name]) => name === 'openbot.create_routine')[1].active, false);
});

test('recusa chamadas por Node, flags extras, caminhos especiais e descritores divergentes', async () => {
  const { calls, client } = routineClient();
  const adapter = createOpenBotAdapter(client);
  const parameters = launcher.prefixArgs.slice(0, 3);
  const script = launcher.prefixArgs[3];
  const cases = [
    undefined,
    { node: 'C:\\Node\\node.exe', script: 'C:\\Dados Ficticios\\launcher.cjs' },
    { executable: 'C:\\Node\\node.exe', prefixArgs: [script] },
    { ...launcher, executable: 'powershell.exe' },
    { ...launcher, executable: 'C:\\perfil-ficticio\\powershell.exe' },
    { ...launcher, executable: launcher.executable + '\n' },
    { ...launcher, prefixArgs: ['-NoProfile', '-File', script] },
    { ...launcher, prefixArgs: ['-NoProfile', '-NoLogo', '-NonInteractive', '-File', script] },
    { ...launcher, prefixArgs: ['-NoProfile', '-NoLogo', '-Command', script] },
    { ...launcher, prefixArgs: [...parameters, 'runtime/runtime-caller.ps1'] },
    { ...launcher, prefixArgs: [...parameters, 'C:\\ficticio\\dados\\..\\runtime-caller.ps1'] },
    { ...launcher, prefixArgs: [...parameters, 'C:\\ficticio\\con\\runtime-caller.ps1'] },
    { ...launcher, prefixArgs: [...parameters, '\\\\host-ficticio\\pasta\\runtime-caller.ps1'] },
    { ...launcher, prefixArgs: [...parameters, '\\\\?\\C:\\ficticio\\runtime-caller.ps1'] },
    { ...posixLauncher, executable: '/usr/bin/sh' },
    { ...posixLauncher, prefixArgs: ['-c', posixLauncher.prefixArgs[0]] },
    { ...posixLauncher, prefixArgs: ['//host-ficticio/runtime-caller.sh'] },
    { ...posixLauncher, prefixArgs: ['/proc/self/fd/1/runtime-caller.sh'] },
  ];
  for (const candidate of cases) {
    await assert.rejects(adapter.createRoutine(spec, undefined, candidate), { code: 'OPENBOT_LAUNCHER_INVALID' });
  }

  const declared = routineInstruction(spec.instruction, launcher);
  await assert.rejects(adapter.createRoutine({ ...spec, instruction: declared }, undefined,
    { ...launcher, prefixArgs: [...parameters, 'C:\\outro\\runtime-caller.ps1'] }), { code: 'OPENBOT_LAUNCHER_INVALID' });
  assert.equal(calls.length, 0);
});

test('o descritor emitido pelo instalador encaixa na instrução da rotina', {
  skip: !['win32', 'darwin', 'linux'].includes(process.platform),
}, () => {
  const windows = process.platform === 'win32';
  const executable = windows ? launcher.executable : posixLauncher.executable;
  const name = windows ? 'runtime-caller.ps1' : 'runtime-caller.sh';
  const directory = resolve('test', 'instalacao ficticia');
  const installed = launcherDescriptor({ directory }, {
    release: { commit: '0'.repeat(40) },
    bootstrap: { caller: { name, executable } },
  });
  assert.deepEqual(installed, {
    executable,
    prefixArgs: [...(windows ? ['-NoProfile', '-NoLogo', '-File'] : []), join(directory, name)],
  });
  assert.ok(routineInstruction(spec.instruction, installed).includes(JSON.stringify(installed)));
});
