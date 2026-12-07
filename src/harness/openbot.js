import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { z } from 'zod';
import { projectDailyRecord } from '../sync-collect.js';
import { documentLimit } from '../sync-files.js';

const agentId = z.string().regex(/^agent-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).length(42);
const routineId = z.string().regex(/^[a-zA-Z0-9_-]+$/).min(1).max(200);
const routineName = z.string().min(1).max(200).refine(name => name.trim().length > 0);
const receiptSchema = z.strictObject({
  agentId, routineId, name: routineName, fingerprint: z.string().length(64).regex(/^[a-f0-9]+$/),
});
const dailySchedule = z.strictObject({
  kind: z.literal('daily'),
  time: z.string().length(5).regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/),
});
const routineSpec = z.strictObject({
  agentId, name: routineName, instruction: z.string().min(1).max(100_000).refine(text => text.trim().length > 0),
  schedule: dailySchedule,
  timezone: z.string().min(1).max(128).refine(timezone => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: timezone });
      return true;
    } catch {
      return false;
    }
  }),
  active: z.literal(false).optional(),
});
const listSchema = z.object({
  routines: z.array(z.object({ id: routineId, name: routineName }).passthrough()),
  webhookRoutines: z.array(z.object({ id: routineId, name: routineName })),
});
const memoryId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}(?![\s\S])/);
const memoryPage = z.strictObject({
  memories: z.array(z.object({
    agentId,
    id: memoryId,
    text: z.string().min(1).max(documentLimit)
      .refine(text => text.trim().length > 0 && text.isWellFormed() && !text.includes('\0')),
    inclusion: z.enum(['essential', 'searchable']),
    site: z.string().max(2048).optional(),
    createdAt: z.string().max(40).optional(),
  })).max(25),
  hasMore: z.boolean(),
  nextCursor: memoryId.nullable(),
});
const maxMemoryRecords = 4096;
const launcherSchema = z.strictObject({
  executable: z.string().max(4096), prefixArgs: z.array(z.string().max(4096)).max(4),
});
const launcherPrefix = 'Memobotserv local launcher: ';
const launcherDirections = [
  'For every memobotserv command, invoke executable with an arguments array containing prefixArgs followed by the command arguments.',
  'The fixed native caller selects the active installed version from local state. The operator manages upgrades separately from this routine.',
  'Use the native caller for sync. It validates the runtime and cleans its environment before accessing the system vault.',
  'Keep credentials out of arguments, environment overrides, messages, and instructions.',
].join('\n');
const messages = {
  OPENBOT_LAUNCHER_INVALID: 'Use o chamador nativo fixo da instalação, com executável absoluto e o prefixo de argumentos exigido.',
  OPENBOT_SESSION_REQUIRED: 'Use um cliente de ferramentas de uma sessão autorizada do OpenBot.',
  OPENBOT_TOOL_FAILED: 'O OpenBot não confirmou a consulta solicitada.',
  OPENBOT_RESPONSE_INVALID: 'A resposta do OpenBot não segue o contrato da ferramenta.',
  OPENBOT_CATALOG_INCOMPLETE: 'O OpenBot indicou skills locais indisponíveis no catálogo.',
  OPENBOT_MEMORY_OWNER_MISMATCH: 'A sessão ou a página de memórias não pertence ao agente esperado.',
  OPENBOT_MEMORY_INCOMPLETE: 'O OpenBot não confirmou a leitura integral das páginas de memórias.',
  OPENBOT_ROUTINE_CONFLICT: 'Há uma rotina com nome, identificador ou conteúdo diferente do recibo.',
  OPENBOT_ROUTINE_UNCONFIRMED: 'O OpenBot não confirmou a alteração. Confira a rotina em modo leitura.',
};

export function routineFingerprint(instruction) {
  return createHash('sha256').update(normalizeInstruction(instruction), 'utf8').digest('hex');
}

export function routineInstruction(instruction, launcher) {
  if (typeof instruction !== 'string') fail('OPENBOT_LAUNCHER_INVALID');
  const text = normalizeInstruction(instruction);
  if (!text.trim()) fail('OPENBOT_LAUNCHER_INVALID');
  const declarations = text.split('\n').filter(line => line.startsWith(launcherPrefix));
  if (declarations.length > 1) fail('OPENBOT_LAUNCHER_INVALID');

  let declared;
  if (declarations.length) {
    try {
      declared = JSON.parse(declarations[0].slice(launcherPrefix.length));
    } catch {
      fail('OPENBOT_LAUNCHER_INVALID');
    }
  }
  const parsed = launcherSchema.safeParse(launcher === undefined ? declared : launcher);
  if (!parsed.success) fail('OPENBOT_LAUNCHER_INVALID');
  const { executable, prefixArgs } = parsed.data;
  if (!validLauncher(executable, prefixArgs)) fail('OPENBOT_LAUNCHER_INVALID');
  const block = '\n\n' + launcherPrefix + JSON.stringify({ executable, prefixArgs }) + '\n' + launcherDirections;
  if (declared !== undefined) {
    if (!text.endsWith(block)) fail('OPENBOT_LAUNCHER_INVALID');
    return text;
  }
  return text + block;
}

function validLauncher(executable, prefixArgs) {
  if (executable === '/bin/sh') {
    const [script] = prefixArgs;
    return prefixArgs.length === 1 && canonicalPosixFile(script) && posix.basename(script) === 'runtime-caller.sh';
  }
  const [noProfile, noLogo, file, script] = prefixArgs;
  return prefixArgs.length === 4 && noProfile === '-NoProfile' && noLogo === '-NoLogo' && file === '-File' &&
    canonicalWindowsFile(executable) && /\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i.test(executable) &&
    canonicalWindowsFile(script) && win32.basename(script) === 'runtime-caller.ps1';
}

function canonicalWindowsFile(value) {
  if (!/^[A-Za-z]:\\/.test(value) || /[<>:"|?*/\u0000-\u001f\u007f]/.test(value.slice(2)) ||
      win32.normalize(value) !== value) return false;
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i;
  return value.slice(3).split('\\').every(part => part && !/[ .]$/.test(part) && !reserved.test(part));
}

function canonicalPosixFile(value) {
  return value.startsWith('/') && !value.startsWith('//') && !/[\\\u0000-\u001f\u007f]/.test(value) &&
    !/^\/(?:dev|proc|sys)(?:\/|$)/.test(value) && !value.endsWith('/') && posix.normalize(value) === value;
}
export function createOpenBotAdapter(client) {
  if (typeof client?.call !== 'function') fail('OPENBOT_SESSION_REQUIRED');

  async function call(tool, args, write = false) {
    try {
      return unwrap(await client.call('openbot.' + tool, args));
    } catch {
      fail(write ? 'OPENBOT_ROUTINE_UNCONFIRMED' : 'OPENBOT_TOOL_FAILED');
    }
  }

  async function readRecord(kind, tool, args) {
    const response = await call(tool, args);
    let data = response;
    if (tool === 'list_local_skills' && !Array.isArray(data)) {
      if (Array.isArray(data?.unreadable) && data.unreadable.length) fail('OPENBOT_CATALOG_INCOMPLETE');
      if (!Array.isArray(data?.unreadable)) fail('OPENBOT_RESPONSE_INVALID');
      data = data.skills;
    }
    if (kind === 'profile' && data?.skillsError !== undefined) fail('OPENBOT_RESPONSE_INVALID');
    return projectDailyRecord({ kind, data });
  }

  async function listRoutines(args) {
    return checked(listSchema, await call('list_routines', args));
  }

  async function readOwned(receipt) {
    const result = await listRoutines({ agentId: receipt.agentId, routineId: receipt.routineId });
    const [routine] = result.routines;
    if (result.routines.length !== 1 || result.webhookRoutines.length || !matchesOwned(routine, receipt)) {
      fail('OPENBOT_ROUTINE_CONFLICT');
    }
    return routine;
  }

  return {
    async collectRecords(writeRecord) {
      if (typeof writeRecord !== 'function') fail('OPENBOT_RESPONSE_INVALID');
      const agents = await readRecord('agents', 'list_agents', {});
      const catalog = await readRecord('catalog', 'list_local_skills', {});
      if (new Set(agents.data.agents.map(agent => agent.id)).size !== agents.data.agents.length) {
        fail('OPENBOT_RESPONSE_INVALID');
      }
      const revisions = new Map();
      for (const { id, version } of catalog.data) addRevision(revisions, id, version);

      await writeRecord(agents);
      await writeRecord(catalog);
      for (const { id } of agents.data.agents) {
        const profile = await readRecord('profile', 'read_agent', { agentId: id });
        if (profile.data.id !== id) fail('OPENBOT_RESPONSE_INVALID');
        for (const link of profile.data.skills) addRevision(revisions, link.skillId, link.installedVersion);
        await writeRecord(profile);
      }

      for (const requested of revisions.values()) {
        const skill = await readRecord('skill', 'read_local_skill', requested);
        if (skill.data.id !== requested.skillId || skill.data.version !== requested.revision) {
          fail('OPENBOT_RESPONSE_INVALID');
        }
        await writeRecord(skill);
      }
      await writeRecord(await readRecord('agents-end', 'list_agents', {}));
      await writeRecord(await readRecord('catalog-end', 'list_local_skills', {}));
    },

    async collectOwnMemories(expectedAgentId) {
      const owner = checked(agentId, expectedAgentId);
      async function requireOwner() {
        const profile = await call('read_agent', {});
        if (profile?.id !== owner || profile.error !== undefined) fail('OPENBOT_MEMORY_OWNER_MISMATCH');
      }

      await requireOwner();
      const entries = [];
      const exportedAt = new Date().toISOString();
      let after = null;
      do {
        const page = checked(memoryPage, await call('list_memories', after === null ? {} : { after }));
        if (page.hasMore !== (page.nextCursor !== null) ||
            (!page.memories.length && (page.hasMore || after !== null)) ||
            entries.length + page.memories.length > maxMemoryRecords) fail('OPENBOT_MEMORY_INCOMPLETE');

        let previousId = after;
        for (const memory of page.memories) {
          if (memory.agentId !== owner) fail('OPENBOT_MEMORY_OWNER_MISMATCH');
          if (previousId !== null && memory.id <= previousId) fail('OPENBOT_MEMORY_INCOMPLETE');
          previousId = memory.id;
          entries.push(memoryEntry(memory, exportedAt));
        }
        if (page.hasMore && page.nextCursor !== previousId) fail('OPENBOT_MEMORY_INCOMPLETE');
        after = page.nextCursor;
      } while (after !== null);

      await requireOwner();
      return {
        schemaVersion: 2,
        agentId: owner,
        memories: { coverage: 'complete', entries },
        learnings: { coverage: 'unavailable', entries: [] },
      };
    },
    async createRoutine(spec, ownReceipt, launcher) {
      const normalized = checked(routineSpec, spec);
      const { agentId, name, schedule, timezone } = normalized;
      const instruction = routineInstruction(normalized.instruction, launcher);
      const fingerprint = routineFingerprint(instruction);
      if (ownReceipt !== undefined) {
        const receipt = checked(receiptSchema, ownReceipt);
        if (receipt.agentId !== agentId || receipt.name !== name || receipt.fingerprint !== fingerprint) {
          fail('OPENBOT_ROUTINE_CONFLICT');
        }
        if (!matchesSchedule(await readOwned(receipt), schedule, timezone)) fail('OPENBOT_ROUTINE_CONFLICT');
        return receipt;
      }

      const existing = await listRoutines({ agentId });
      if ([...existing.routines, ...existing.webhookRoutines].some(routine => routine.name.trim().toLowerCase() === name.trim().toLowerCase())) {
        fail('OPENBOT_ROUTINE_CONFLICT');
      }
      const created = await call('create_routine', { agentId, name, instruction, schedule, timezone, active: false }, true);
      const id = routineId.safeParse(created?.id);
      const receipt = { agentId, routineId: created?.id, name, fingerprint };
      if (!id.success || !matchesOwned(created, receipt) || !matchesSchedule(created, schedule, timezone) || created.active !== false) {
        fail('OPENBOT_ROUTINE_UNCONFIRMED');
      }
      try {
        const saved = await readOwned(receipt);
        if (saved.active !== false || !matchesSchedule(saved, schedule, timezone)) fail('OPENBOT_ROUTINE_UNCONFIRMED');
      } catch {
        fail('OPENBOT_ROUTINE_UNCONFIRMED');
      }
      return receipt;
    },

    async activateOwnRoutine(ownReceipt) {
      const receipt = checked(receiptSchema, ownReceipt);
      const { agentId, routineId } = receipt;
      const current = await readOwned(receipt);
      const schedule = checked(dailySchedule, current.trigger?.schedule);
      const timezone = current.timezone;
      if (current.trigger?.kind !== 'schedule' || typeof timezone !== 'string' || typeof current.active !== 'boolean') {
        fail('OPENBOT_ROUTINE_CONFLICT');
      }
      if (current.active) return receipt;

      const saved = await call('update_routine', { agentId, routineId, active: true }, true);
      if (!matchesOwned(saved, receipt) || saved.active !== true || !matchesSchedule(saved, schedule, timezone)) {
        fail('OPENBOT_ROUTINE_UNCONFIRMED');
      }
      try {
        const confirmed = await readOwned(receipt);
        if (confirmed.active !== true || !matchesSchedule(confirmed, schedule, timezone)) fail('OPENBOT_ROUTINE_UNCONFIRMED');
      } catch {
        fail('OPENBOT_ROUTINE_UNCONFIRMED');
      }
      return receipt;
    },

    async deleteOwnRoutine(ownReceipt) {
      const receipt = checked(receiptSchema, ownReceipt);
      const { agentId, routineId } = receipt;
      const before = await listRoutines({ agentId });
      if (before.webhookRoutines.some(routine => routine.id === routineId)) fail('OPENBOT_ROUTINE_CONFLICT');
      if (!before.routines.some(routine => routine.id === routineId)) return { status: 'absent', agentId, routineId };

      await readOwned(receipt);
      const result = await call('delete_routine', { agentId, routineId }, true);
      if (result?.deleted !== true || result.agentId !== agentId || result.routineId !== routineId) {
        fail('OPENBOT_ROUTINE_UNCONFIRMED');
      }
      try {
        const after = await listRoutines({ agentId });
        if ([...after.routines, ...after.webhookRoutines].some(routine => routine.id === routineId)) {
          fail('OPENBOT_ROUTINE_UNCONFIRMED');
        }
      } catch {
        fail('OPENBOT_ROUTINE_UNCONFIRMED');
      }
      return { status: 'deleted', agentId, routineId };
    },
  };
}

function memoryEntry({ id, text, inclusion, site, createdAt }, exportedAt) {
  let created = exportedAt;
  if (createdAt !== undefined) {
    const utc = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|\+00:00)(?![\s\S])/.exec(createdAt);
    if (!utc) fail('OPENBOT_RESPONSE_INVALID');
    const wholeSecond = utc[1] + '.000Z';
    const parsed = new Date(wholeSecond);
    if (!Number.isFinite(parsed.valueOf()) || parsed.toISOString() !== wholeSecond) fail('OPENBOT_RESPONSE_INVALID');
    created = createdAt;
  }
  return {
    id: createHash('sha256').update(id, 'utf8').digest('hex'),
    created, source: 'native-memory', scope: memoryScope(site), body: text, inclusion,
  };
}

function memoryScope(site) {
  if (site === undefined) return 'agent';
  const parts = /^(?:(https?):\/\/)?(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(?![\s\S])/i.exec(site);
  if (!parts) fail('OPENBOT_RESPONSE_INVALID');

  const [, scheme, address, port] = parts;
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) fail('OPENBOT_RESPONSE_INVALID');
  let parsed;
  try {
    parsed = new URL((scheme ?? 'http') + '://' + address + (port === undefined ? '' : ':' + port));
  } catch {
    fail('OPENBOT_RESPONSE_INVALID');
  }

  const host = parsed.hostname.replace(/\.$/, '');
  const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!host.startsWith('[') && (host.length > 253 || !host.split('.').every(label => dnsLabel.test(label)))) {
    fail('OPENBOT_RESPONSE_INVALID');
  }
  if (scheme) return 'site:' + parsed.protocol + '//' + host + (parsed.port ? ':' + parsed.port : '');
  return 'site:' + host + (port === undefined ? '' : ':' + Number(port));
}
function checked(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) fail('OPENBOT_RESPONSE_INVALID');
  return result.data;
}

function unwrap(result) {
  if (result?.isError === true || result?.success === false) fail('OPENBOT_TOOL_FAILED');
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const pieces = result?.contentItems ?? result?.content;
  if (Array.isArray(pieces) && pieces.length === 1 &&
      ['text', 'inputText'].includes(pieces[0]?.type) && typeof pieces[0].text === 'string') {
    return JSON.parse(pieces[0].text);
  }
  return result;
}

function normalizeInstruction(instruction) {
  return instruction.replace(/\r\n?/g, '\n');
}

function matchesOwned(routine, receipt) {
  return routine?.id === receipt.routineId && routine.agentId === receipt.agentId && routine.name === receipt.name &&
    routine.instructionTruncated !== true && typeof routine.instruction === 'string' &&
    routineFingerprint(routine.instruction) === receipt.fingerprint;
}

function matchesSchedule(routine, schedule, timezone) {
  return routine.trigger?.kind === 'schedule' && routine.trigger.schedule?.kind === schedule.kind &&
    routine.trigger.schedule.time === schedule.time && routine.timezone === timezone;
}

function addRevision(revisions, skillId, revision) {
  revisions.set(skillId + '/' + revision, { skillId, revision });
}

function fail(code) {
  throw Object.assign(new Error(messages[code]), { code });
}

