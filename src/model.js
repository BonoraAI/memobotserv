import { createHash } from 'node:crypto';
import { z } from 'zod';

export class MemobotError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const sha = z.string().regex(/^[a-f0-9]{40}$/);
const componentPattern = /^(?!con(?:\.|$)|prn(?:\.|$)|aux(?:\.|$)|nul(?:\.|$)|(?:com|lpt)[1-9](?:\.|$))[a-z0-9][a-z0-9_-]{0,63}$/;
const supportPattern = /^(?!con(?:\.|$)|prn(?:\.|$)|aux(?:\.|$)|nul(?:\.|$)|(?:com|lpt)[1-9](?:\.|$))[a-z0-9][a-z0-9_.-]{0,63}$/;
export const logicalId = z.string().regex(componentPattern);
export const kinds = z.enum(['config', 'profile', 'instructions', 'memory', 'learning', 'skill', 'skill_file']);

const maxDocumentBytes = 128 * 1024;
const privateMaterial = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_|sk-(?:proj-|live-|test-)?)[A-Za-z0-9_-]{16,}|\bAKIA[A-Z0-9]{16}\b|\b(?:password|passwd|client[_ -]?secret|api[_ -]?key|access[_ -]?token|refresh[_ -]?token)\s*["']?\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{8,}/i;

const profile = z.strictObject({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  id: logicalId,
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  role: z.string().max(200).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
const legacyConfig = z.strictObject({
  schemaVersion: z.literal(1),
  defaults: z.record(z.string(), z.unknown()),
  agentLayout: z.literal('name-slug').optional(),
});
const config = z.discriminatedUnion('schemaVersion', [
  legacyConfig,
  legacyConfig.extend({ schemaVersion: z.literal(2), agentLayout: z.literal('name-slug') }),
]);

const recordFields = ['id', 'created', 'source', 'scope', 'inclusion'];
const recordSchema = z.strictObject({
  id: logicalId,
  created: z.string().refine(isUtcTimestamp),
  source: z.enum(['native-memory', 'agent-note', 'user-correction', 'skill-revision', 'imported']),
  scope: z.string().refine(isRecordScope),
  inclusion: z.enum(['essential', 'searchable']).optional(),
  body: z.string(),
});

function isUtcTimestamp(value) {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|\+00:00)$/.exec(value);
  if (!match) return false;
  const normalized = new Date(match[1] + 'Z');
  return Number.isFinite(normalized.valueOf()) && normalized.toISOString().slice(0, 19) === match[1];
}

function isRecordScope(value) {
  if (value === 'agent') return true;
  if (value.startsWith('project:')) return logicalId.safeParse(value.slice(8)).success;
  if (!value.startsWith('site:')) return false;
  const site = value.slice(5);
  const host = site.replace(/^https?:\/\//i, '');
  const parts = /^(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(host);
  if (!parts || (parts[2] && Number(parts[2]) < 1)) return false;
  if (!parts[1].startsWith('[') && (parts[1].length > 253 ||
      !parts[1].split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label)))) return false;
  // The URL parser checks the IPv6 structure and the actual port range.
  return URL.canParse('https://' + host);
}

function invalidRecord() {
  throw new MemobotError('INVALID_CONTENT', 'O registro portátil precisa de metadados válidos e de um ID igual ao nome do arquivo.');
}

export function hasPortableFrontMatter(content) {
  if (typeof content !== 'string' || !/^\uFEFF?---\r?\n/.test(content)) return false;
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
  if (header === undefined) return false;
  const keys = new Set(header.split(/\r?\n/).map(line => line.split(':', 1)[0]));
  return ['id', 'created', 'source', 'scope'].every(field => keys.has(field));
}

export function parsePortableRecord(doc, content) {
  if (!doc || !['memory', 'learning'].includes(doc.kind) || !logicalId.safeParse(doc.id).success) invalidRecord();
  validateContent(doc, content);
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!front) invalidRecord();
  const record = { body: content.slice(front[0].length).replace(/^\r?\n/, '') };
  for (const line of front[1].split(/\r?\n/)) {
    const colon = line.indexOf(': ');
    const key = line.slice(0, colon);
    const scalar = line.slice(colon + 2);
    if (colon === -1 || !recordFields.includes(key) || Object.hasOwn(record, key) ||
        !scalar.startsWith('"') || !scalar.endsWith('"')) invalidRecord();
    try {
      record[key] = JSON.parse(scalar);
    } catch {
      invalidRecord();
    }
  }
  if (!recordSchema.safeParse(record).success || record.id !== doc.id) invalidRecord();
  return record;
}

export function validatePortableRecord(doc, content) {
  parsePortableRecord(doc, content);
  return content;
}

export function renderPortableRecord(record, kind = 'memory') {
  if (!recordSchema.safeParse(record).success || !['memory', 'learning'].includes(kind)) invalidRecord();
  const rows = recordFields.filter(key => record[key] !== undefined)
    .map(key => key + ': ' + JSON.stringify(record[key]));
  return validateContent({ kind, id: record.id }, ['---', ...rows, '---', '', record.body].join('\n'));
}

export function readConfig(env) {
  const input = z.object({
    MEMOBOT_GITHUB_REPO_ID: z.string().regex(/^[1-9]\d*$/).refine(value => Number.isSafeInteger(Number(value))),
    MEMOBOT_GITHUB_REPO: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/),
    MEMOBOT_GITHUB_BRANCH: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/).default('main'),
    MEMOBOT_AGENT_ID: logicalId,
    MEMOBOT_ROLE: z.enum(['read-only', 'agent', 'admin']).default('read-only'),
    MEMOBOT_GITHUB_TOKEN: z.string().min(1).regex(/^\S+$/),
  }).safeParse(env);
  if (!input.success) {
    if (input.error.issues.some(issue => issue.path[0] === 'MEMOBOT_GITHUB_REPO_ID')) {
      throw new MemobotError('CONFIG_ERROR', 'Defina MEMOBOT_GITHUB_REPO_ID com o ID numérico positivo do repositório aprovado, obtido nos metadados do GitHub.');
    }
    const names = input.error.issues.map(issue => issue.path[0]).join(', ');
    throw new MemobotError('CONFIG_ERROR', 'Configuração ausente ou inválida em ' + names + '.');
  }
  const settings = input.data;
  return {
    repository: settings.MEMOBOT_GITHUB_REPO,
    repositoryId: Number(settings.MEMOBOT_GITHUB_REPO_ID),
    branch: settings.MEMOBOT_GITHUB_BRANCH,
    agentId: settings.MEMOBOT_AGENT_ID,
    role: settings.MEMOBOT_ROLE,
    token: settings.MEMOBOT_GITHUB_TOKEN,
  };
}

export function pathFor(agentId, kind, id) {
  const prefix = 'agents/' + agentId + '/';
  if (kind === 'config' || kind === 'profile' || kind === 'instructions') {
    if (id !== undefined) invalidId();
    return { kind, path: { config: 'memobot.json', profile: prefix + 'profile.json', instructions: prefix + 'instructions.md' }[kind] };
  }
  if (kind === 'skill_file') {
    const [slug, ...segments] = typeof id === 'string' ? id.split('/') : [];
    if (!logicalId.safeParse(slug).success || segments.length < 1 || segments.length > 4 ||
        segments.some(part => !supportPattern.test(part) || part.includes('..') || part.endsWith('.'))) invalidId();
    return { kind, id, path: prefix + 'skills/' + id };
  }
  if (!logicalId.safeParse(id).success) invalidId();
  const relative = {
    memory: 'memories/' + id + '.md',
    learning: 'learnings/' + id + '.md',
    skill: 'skills/' + id + '/SKILL.md',
  }[kind];
  return { kind, id, path: prefix + relative };
}

function invalidId() {
  throw new MemobotError('INVALID_ID', 'Identificador incompatível com o tipo de documento.');
}

export function identify(agentId, kind, relativePath) {
  let id;
  if (kind === 'memory' || kind === 'learning') {
    if (!relativePath.endsWith('.md')) return null;
    id = relativePath.slice(0, -3);
  } else if (kind === 'skill') {
    if (!relativePath.endsWith('/SKILL.md')) return null;
    id = relativePath.slice(0, -9);
  } else {
    id = relativePath;
    if (relativePath.endsWith('/SKILL.md')) return null;
  }
  try {
    return pathFor(agentId, kind, id);
  } catch (error) {
    if (error.code === 'INVALID_ID') return null;
    throw error;
  }
}

export function validateContent(doc, content, agentId) {
  if (typeof content !== 'string' || content.includes('\0') ||
      !content.isWellFormed() || Buffer.byteLength(content, 'utf8') > maxDocumentBytes) {
    throw new MemobotError('INVALID_CONTENT', 'O documento deve ser texto UTF-8 de até 128 KiB.');
  }
  assertNoPrivateMaterial(content);
  if (doc.kind === 'profile' || doc.kind === 'config') {
    let data;
    try {
      data = JSON.parse(content);
    } catch {
      throw new MemobotError('INVALID_CONTENT', 'O documento deve ser JSON válido.');
    }
    const schema = doc.kind === 'profile' ? profile : config;
    if (!schema.safeParse(data).success || (doc.kind === 'profile' && data.id !== agentId)) {
      throw new MemobotError('INVALID_CONTENT', 'A versão, a estrutura ou a identidade do documento é inválida.');
    }
  }
  if (doc.kind === 'skill') {
    const frontmatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
    const names = frontmatter?.split(/\r?\n/).filter(line => /^name:/.test(line));
    const name = names?.length === 1 ? names[0].slice(5).trim() : null;
    const label = name?.replace(/^(['"])(.*)\1$/, '$2');
    if (!label || !/^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(label) ||
        label.toLowerCase().replace(/ +/g, '-') !== doc.id ||
        !/^description:[ \t]*\S+/m.test(frontmatter)) {
      throw new MemobotError('INVALID_CONTENT', 'O SKILL.md precisa de name igual ao identificador e de description.');
    }
  }
  return content;
}

export function assertNoPrivateMaterial(content) {
  if (privateMaterial.test(content)) {
    throw new MemobotError('SENSITIVE_CONTENT', 'O documento parece conter uma credencial.');
  }
}

export function gitBlobSha(content) {
  return createHash('sha1').update('blob ' + Buffer.byteLength(content, 'utf8') + '\0')
    .update(content, 'utf8').digest('hex');
}

export function assertSafeBlob(entry) {
  if (entry?.type !== 'blob' || entry.mode !== '100644' || !sha.safeParse(entry.sha).success) {
    throw new MemobotError('UNSUPPORTED_REPOSITORY_OBJECT', 'O caminho deve apontar para um arquivo regular sem permissão de execução.');
  }
  return entry;
}

export function assertBlobSize(entry) {
  if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > maxDocumentBytes) {
    throw new MemobotError('INVALID_CONTENT', 'O tamanho do arquivo remoto excede 128 KiB ou é inválido.');
  }
}
