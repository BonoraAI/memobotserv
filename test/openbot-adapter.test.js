import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createOpenBotAdapter, routineFingerprint, routineInstruction } from '../src/harness/openbot.js';
import { buildDailySnapshot } from '../src/sync-collect.js';
import { projectHolderSnapshot } from '../src/holder-export.js';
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


function memoryRow(id, changes = {}) {
  return {
    agentId, id, text: 'Preferência fictícia para teste.', inclusion: 'searchable',
    origin: 'manual', userControlled: true, revision: 2, updatedAt: '2000-01-01T00:00:00Z',
    ...changes,
  };
}

function memoriesClient(pages, profiles = [{ id: agentId }]) {
  const calls = [];
  let page = 0;
  let profile = 0;
  return {
    calls,
    client: {
      async call(name, args) {
        calls.push([name, args]);
        if (name === 'openbot.read_agent') {
          assert.deepEqual(args, {});
          return profiles[Math.min(profile++, profiles.length - 1)];
        }
        assert.equal(name, 'openbot.list_memories');
        assert.ok(page < pages.length);
        return pages[page++];
      },
    },
  };
}

test('recolhe todas as páginas do titular, com cursor oficial no pedido e projeção mínima no envelope', async () => {
  const { client, calls } = memoriesClient([
    { memories: [memoryRow('memory-001', {
      site: 'HTTPS://Example.Invalid:443', createdAt: '2001-02-03T04:05:06.004567Z',
    })], hasMore: true, nextCursor: 'memory-001' },
    { memories: [memoryRow('memory-002', { inclusion: 'essential' }), memoryRow('memory-003')], hasMore: false, nextCursor: null },
  ]);
  const result = await createOpenBotAdapter(client).collectOwnMemories(agentId);
  const exportedAt = result.memories.entries[1].created;
  assert.match(exportedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const entry = (sourceId, created, scope, inclusion) => ({
    id: createHash('sha256').update(sourceId).digest('hex'),
    created, source: 'native-memory', scope, body: 'Preferência fictícia para teste.', inclusion,
  });
  assert.deepEqual(result, {
    schemaVersion: 2,
    agentId,
    memories: {
      coverage: 'complete',
      entries: [
        entry('memory-001', '2001-02-03T04:05:06.004567Z', 'site:https://example.invalid', 'searchable'),
        entry('memory-002', exportedAt, 'agent', 'essential'),
        entry('memory-003', exportedAt, 'agent', 'searchable'),
      ],
    },
    learnings: { coverage: 'unavailable', entries: [] },
  });
  assert.deepEqual(calls, [
    ['openbot.read_agent', {}],
    ['openbot.list_memories', {}],
    ['openbot.list_memories', { after: 'memory-001' }],
    ['openbot.read_agent', {}],
  ]);
});

test('aceita coleção vazia confirmada e bloqueia usuário ou identidade de sessão divergentes', async () => {
  const empty = { memories: [], hasMore: false, nextCursor: null };
  const own = memoriesClient([empty]);
  const wrong = memoriesClient([], [{ id: secondAgentId }]);
  await assert.rejects(createOpenBotAdapter(wrong.client).collectOwnMemories(agentId), { code: 'OPENBOT_MEMORY_OWNER_MISMATCH' });
  assert.deepEqual(wrong.calls, [['openbot.read_agent', {}]]);
  await assert.rejects(createOpenBotAdapter(wrong.client).collectOwnMemories('agente-inválido'), { code: 'OPENBOT_RESPONSE_INVALID' });
  assert.equal(wrong.calls.length, 1);
  assert.deepEqual(await createOpenBotAdapter(own.client).collectOwnMemories(agentId),
    { schemaVersion: 2, agentId, memories: { coverage: 'complete', entries: [] }, learnings: { coverage: 'unavailable', entries: [] } });

  const drift = memoriesClient([empty], [{ id: agentId }, { id: secondAgentId }]);
  await assert.rejects(createOpenBotAdapter(drift.client).collectOwnMemories(agentId), { code: 'OPENBOT_MEMORY_OWNER_MISMATCH' });
});

test('rejeita resposta ambígua, registro de outro titular ou metadados inválidos', async () => {
  const invalid = [
    [{ memories: [], nextCursor: null }, 'OPENBOT_RESPONSE_INVALID'],
    [{ memories: [], hasMore: false }, 'OPENBOT_RESPONSE_INVALID'],
    [{ memories: [], hasMore: false, nextCursor: null, error: 'erro fictício' }, 'OPENBOT_RESPONSE_INVALID'],
    [{ memories: [memoryRow('memory-001', { agentId: secondAgentId })], hasMore: false, nextCursor: null }, 'OPENBOT_MEMORY_OWNER_MISMATCH'],
    [{ memories: [memoryRow('memory-001', { agentId: undefined })], hasMore: false, nextCursor: null }, 'OPENBOT_RESPONSE_INVALID'],
    [{ memories: [memoryRow('memory-001', { inclusion: 'incerta' })], hasMore: false, nextCursor: null }, 'OPENBOT_RESPONSE_INVALID'],
    ...[
      { site: 'https://example.invalid/caminho' },
      { site: 'https://example.invalid/a/..' },
      { site: 'https://example.invalid?query=exemplo' },
      { site: 'https://example.invalid#exemplo' },
      { site: 'https://exemplo:segredo-ficticio@example.invalid' },
      { site: 'example.invalid:65536' },
      { createdAt: '2001-02-30T04:05:06.000Z' },
    ].map(changes => [
      { memories: [memoryRow('memory-001', changes)], hasMore: false, nextCursor: null }, 'OPENBOT_RESPONSE_INVALID',
    ]),
    [{ success: false, contentItems: [{ type: 'inputText', text: 'detalhe fictício' }] }, 'OPENBOT_TOOL_FAILED'],
  ];
  for (const [page, code] of invalid) {
    const { client } = memoriesClient([page]);
    await assert.rejects(createOpenBotAdapter(client).collectOwnMemories(agentId), { code });
  }
});

test('interrompe paginação com cursor incoerente, repetição, retrocesso ou página final faltante', async () => {
  const first = { memories: [memoryRow('memory-002')], hasMore: true, nextCursor: 'memory-002' };
  const invalid = [
    [{ ...first, nextCursor: null }],
    [{ ...first, hasMore: false }],
    [{ ...first, nextCursor: 'memory-003' }],
    [{ ...first, memories: [] }],
    [first, first],
    [first, { memories: [memoryRow('memory-001')], hasMore: false, nextCursor: null }],
    [first, { memories: [], hasMore: false, nextCursor: null }],
    [{ memories: [memoryRow('memory-001'), memoryRow('memory-001')], hasMore: false, nextCursor: null }],
  ];
  for (const pages of invalid) {
    const { client } = memoriesClient(pages);
    await assert.rejects(createOpenBotAdapter(client).collectOwnMemories(agentId), { code: 'OPENBOT_MEMORY_INCOMPLETE' });
  }
});

test('rejeita a rodada inteira quando a coleção excede o limite de 4.096 registros do manifesto', async () => {
  const records = Array.from({ length: 4097 }, (_, index) => memoryRow('memory-' + String(index).padStart(4, '0')));
  const pages = [];
  for (let index = 0; index < records.length; index += 25) {
    const memories = records.slice(index, index + 25);
    const hasMore = index + 25 < records.length;
    pages.push({ memories, hasMore, nextCursor: hasMore ? memories.at(-1).id : null });
  }
  const { client } = memoriesClient(pages);
  await assert.rejects(createOpenBotAdapter(client).collectOwnMemories(agentId), { code: 'OPENBOT_MEMORY_INCOMPLETE' });
});


test('preserva o corpo e canonicaliza escopos de host com porta e IPv6', async () => {
  const body = 'Preferência fictícia.\r\n  Linha com recuo.  ';
  const { client } = memoriesClient([{
    memories: [
      memoryRow('memory-001', { site: 'Example.Invalid.:00443', text: body }),
      memoryRow('memory-002', { site: '[2001:0db8::1]:08443' }),
      memoryRow('memory-003', { site: 'HTTP://[2001:db8::2]:80', createdAt: '2002-03-04T05:06:07.89+00:00' }),
    ],
    hasMore: false, nextCursor: null,
  }]);
  const collected = await createOpenBotAdapter(client).collectOwnMemories(agentId);
  const entries = collected.memories.entries;
  assert.equal(entries[0].body, body);
  assert.equal(entries[2].created, '2002-03-04T05:06:07.89+00:00');
  assert.deepEqual(entries.map(item => item.scope), [
    'site:example.invalid:443', 'site:[2001:db8::1]:8443', 'site:http://[2001:db8::2]',
  ]);

  const projected = projectHolderSnapshot(collected, agentId);
  assert.deepEqual(projected.counts, { agents: 1, memories: 3, learnings: 0 });
  assert.deepEqual(projected.gaps, [{ agentId, category: 'learnings', reason: 'unavailable' }]);
  assert.ok(projected.documents.find(doc => doc.record.id === entries[0].id).content.endsWith(body));
});
