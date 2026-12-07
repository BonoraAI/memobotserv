import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { logicalId, MemobotError } from './model.js';
import { readSource } from './sync-files.js';

const agentId = z.string().regex(/^agent-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const localSkillId = z.string().regex(/^local-skill-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const version = z.int().min(1);
const agents = z.object({ agents: z.array(z.object({ id: agentId })).min(1).max(1000) });
const catalog = z.array(z.object({ id: localSkillId, slug: logicalId, version })).max(1000);
const installedSkill = z.object({
  origin: z.literal('local'), skillId: localSkillId, installedVersion: version, enabled: z.boolean(),
});
const otherSkill = z.object({ origin: z.string().min(1).refine(origin => origin !== 'local') })
  .transform(() => null);
const profile = z.object({
  id: agentId, name: z.string().min(1).max(200), title: z.string().max(200),
  description: z.string().max(2000).optional(),
  skills: z.array(z.union([installedSkill, otherSkill]))
    .transform(skills => skills.filter(Boolean))
    .pipe(z.array(installedSkill).max(512)),
});
const skill = z.object({
  id: localSkillId, slug: logicalId, version,
  files: z.array(z.string().min(1).max(512)).min(1).max(512)
    .refine(files => files.includes('SKILL.md') && new Set(files.map(file => file.toLowerCase())).size === files.length),
  archivePath: z.string().min(1).max(32767),
});
const schemas = { agents, catalog, profile, skill, 'agents-end': agents, 'catalog-end': catalog };
const envelope = z.strictObject({ kind: z.enum(Object.keys(schemas)), data: z.unknown() });
const maxRevisions = 4096;
const maxBundleBytes = 8 * 1024 * 1024;
const compare = (a, b) => (a < b ? -1 : Number(a > b));
const compareRevisions = (a, b) => compare(a.skillId, b.skillId) || a.version - b.version;
const revisionKey = (skillId, revision) => `${skillId}/${revision}`;

export function projectDailyRecord(value) {
  const record = envelope.safeParse(value);
  if (!record.success) invalidRecord();
  const { kind } = record.data;
  const projected = schemas[kind].safeParse(record.data.data);
  if (!projected.success) invalidRecord();
  return { kind, data: projected.data };
}

export async function buildDailySnapshot(records, roots) {
  if (!Array.isArray(records) || records.length < 5 || records.length > 4 + 1000 + maxRevisions) invalidRecord();
  const projected = records.map(projectDailyRecord);
  const opening = byKey(projected.slice(0, 2), record => record.kind);
  const closing = byKey(projected.slice(-2), record => record.kind);
  if (!opening.has('agents') || !opening.has('catalog') || !closing.has('agents-end') || !closing.has('catalog-end')) {
    inconsistentRecords();
  }

  const inventory = byKey(opening.get('agents').data.agents, entry => entry.id);
  const finalInventory = byKey(closing.get('agents-end').data.agents, entry => entry.id);
  const published = catalogById(opening.get('catalog').data);
  const finalPublished = catalogById(closing.get('catalog-end').data);
  if (!sameKeys(inventory, finalInventory) || !sameKeys(published, finalPublished) ||
      [...published.values()].some(entry => {
        const final = finalPublished.get(entry.id);
        return entry.slug !== final.slug || entry.version !== final.version;
      })) inconsistentRecords();

  const body = projected.slice(2, -2);
  if (body.some(record => record.kind !== 'profile' && record.kind !== 'skill')) inconsistentRecords();
  const profiles = byKey(body.filter(record => record.kind === 'profile').map(record => record.data), entry => entry.id);
  const revisions = byKey(body.filter(record => record.kind === 'skill').map(record => record.data),
    entry => revisionKey(entry.id, entry.version));
  if (!sameKeys(inventory, profiles) || revisions.size > maxRevisions) inconsistentRecords();

  const requiredRevisions = new Set();
  const publishedSkills = [...published.values()].map(({ id, slug, version }) => {
    const key = revisionKey(id, version);
    if (revisions.get(key)?.slug !== slug) inconsistentRecords();
    requiredRevisions.add(key);
    return { skillId: id, slug, version };
  }).sort(compareRevisions);

  const activeAgentIds = [...inventory.keys()].sort(compare);
  const agents = activeAgentIds.map(id => {
    const { name, title, description, skills: links } = profiles.get(id);
    byKey(links, link => link.skillId);
    const skills = links.map(({ skillId, installedVersion, enabled }) => {
      const key = revisionKey(skillId, installedVersion);
      const detail = revisions.get(key);
      if (!detail) inconsistentRecords();
      requiredRevisions.add(key);
      return { skillId, slug: detail.slug, version: installedVersion, enabled };
    }).sort(compareRevisions);
    byKey(skills, link => link.slug);
    const profile = description === undefined ? { name, title } : { name, title, description };
    return { id, profile, skills, memories: null, learnings: null };
  });
  if (requiredRevisions.size !== revisions.size) inconsistentRecords();

  const skillManifests = [];
  for (const { id, version, files, archivePath } of revisions.values()) {
    const parts = [id, String(version), 'bundle.zip'];
    if (archivePath !== resolve(roots.skills, ...parts)) {
      throw new MemobotError('UNSAFE_SOURCE', 'O caminho informado para o pacote difere do caminho oficial da revisão.');
    }
    const bytes = await readSource(roots.skills, parts, maxBundleBytes);
    if (bytes === null) inconsistentRecords();
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    skillManifests.push({ skillId: id, version, sha256, files: [...files].sort(compare) });
  }
  return { schemaVersion: 1, activeAgentIds, agents, skillManifests: skillManifests.sort(compareRevisions), publishedSkills };
}

function catalogById(entries) {
  byKey(entries, entry => entry.slug);
  return byKey(entries, entry => entry.id);
}

function byKey(items, keyOf) {
  const map = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (map.has(key)) inconsistentRecords();
    map.set(key, item);
  }
  return map;
}

function sameKeys(first, second) {
  return first.size === second.size && [...first.keys()].every(key => second.has(key));
}

function invalidRecord() {
  throw new MemobotError('INVALID_COLLECT', 'A coleta contém um registro OpenBot malformado.');
}

function inconsistentRecords() {
  throw new MemobotError('INCONSISTENT_COLLECT', 'A coleta contém inventários, perfis ou revisões ausentes, duplicados ou divergentes.');
}
