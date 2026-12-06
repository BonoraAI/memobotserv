import { createHash } from 'node:crypto';
import { z } from 'zod';
import { agentIdPattern, assignAgentFolders, catalogFolder as catalogId } from './agent-slug.js';
import { gitBlobSha, logicalId, MemobotError, pathFor, validateContent } from './model.js';
import { decodeText, documentLimit, readSkill, readSource } from './sync-files.js';

const agentId = z.string().regex(agentIdPattern);
const localSkillId = z.string().regex(/^local-skill-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
const version = z.int().min(1);
const skillReference = z.strictObject({ skillId: localSkillId, slug: logicalId, version });
const skillInstallation = skillReference.extend({ enabled: z.boolean() });
const skillManifest = z.strictObject({
  skillId: localSkillId, version, sha256: z.string().regex(/^[a-f0-9]{64}$/),
  files: z.array(z.string().min(1).max(512)).max(512),
});
const record = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  text: z.string().max(documentLimit),
  site: z.string().max(2048).optional(),
  inclusion: z.enum(['essential', 'searchable']).optional(),
});
const collection = source => z.strictObject({
  source: z.literal(source), agentId, records: z.array(record).max(4096),
}).nullable();
const agent = z.strictObject({
  id: agentId,
  profile: z.strictObject({
    name: z.string().min(1).max(200), title: z.string().max(200), description: z.string().max(2000).optional(),
  }).nullable(),
  skills: z.array(skillInstallation).max(512).nullable(),
  memories: collection('openbot.list_memories'),
  learnings: collection('authorized_learnings_export'),
});
const schema = z.strictObject({
  schemaVersion: z.literal(1),
  activeAgentIds: z.array(agentId).min(1).max(1000),
  agents: z.array(agent).max(1000),
  skillManifests: z.array(skillManifest).max(4096),
  publishedSkills: z.array(skillReference).max(1000).nullable(),
});

const maxExportBytes = 16 * 1024 * 1024;
const maxExportDocs = 16_000;
const by = (a, b) => (a < b ? -1 : Number(a > b));
const skillKey = ref => `${ref.skillId}/${ref.version}`;

export async function projectDailySnapshot(input, roots) {
  if (!Array.isArray(input?.agents) || input.agents.some(agent => agent?.memories !== null || agent?.learnings !== null)) {
    throw new MemobotError('INCOMPLETE_EXPORT', 'A coleta diária exige memórias e aprendizados fora do lote.');
  }
  const result = await projectSnapshot(input, roots);
  if (result.gaps.some(gap => gap.category !== 'memories' && gap.category !== 'learnings')) {
    throw new MemobotError('INCOMPLETE_EXPORT', 'A coleta diária não abrangeu todos os perfis, instruções ou skills.');
  }
  return result;
}

export async function projectSnapshot(value, roots) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new MemobotError('INVALID_EXPORT', 'O manifesto OpenBot não segue o formato de sincronização v1.');
  const input = parsed.data;
  const inventory = new Set(input.activeAgentIds);
  if (inventory.size !== input.activeAgentIds.length) invalidInventory();
  const agents = unique(input.agents, entry => entry.id, invalidInventory);
  if ([...agents.keys()].some(id => !inventory.has(id))) invalidInventory();
  const agentFolders = assignAgentFolders(input.agents.filter(entry => entry.profile)
    .map(({ id, profile }) => ({ id, name: profile.name })));
  const manifests = unique(input.skillManifests, skillKey, invalidInventory);
  const docs = new Map();
  const coverage = [];
  const gaps = [];
  const counts = { agents: inventory.size, profiles: 0, instructions: 0, skills: 0, supportFiles: 0,
    memories: 0, learnings: 0, publishedSkills: 0, publishedSupportFiles: 0 };
  let bytes = 0;

  function add(id, doc, content) {
    validateContent(doc, content, id);
    const folder = id === catalogId ? catalogId : agentFolders.get(id);
    if (!folder) invalidInventory();
    const { path } = pathFor(folder, doc.kind, doc.id);
    const key = path.toLowerCase();
    if (docs.has(key)) invalidInventory();
    bytes += Buffer.byteLength(content);
    if (bytes > maxExportBytes || docs.size >= maxExportDocs) {
      throw new MemobotError('EXPORT_TOO_LARGE', 'O conjunto exportado excede o limite local de leitura.');
    }
    docs.set(key, { path, content, revision: gitBlobSha(content) });
  }

  async function addSkills(id, references, scope) {
    if (references === null) {
      gaps.push({ agentId: id, category: scope, reason: 'unavailable' });
      return null;
    }
    unique(references, ref => ref.slug, invalidInventory);
    unique(references, ref => ref.skillId, invalidInventory);
    const catalog = id === catalogId;
    const exportedVersions = new Map();
    for (const ref of [...references].sort((a, b) => by(a.slug, b.slug))) {
      let bundle = null;
      let reason = 'archive-unavailable';
      try {
        bundle = await readSkill(roots.skills, manifests.get(skillKey(ref)), ref, id);
      } catch (error) {
        if (error.code !== 'INVALID_SKILL_BUNDLE') throw error;
        reason = 'archive-incompatible';
      }
      if (bundle === null) {
        gaps.push({ agentId: id, category: scope, reason, skillId: ref.skillId, version: ref.version });
        continue;
      }
      for (const doc of bundle) add(id, doc, doc.content);
      counts[catalog ? 'publishedSkills' : 'skills'] += 1;
      counts[catalog ? 'publishedSupportFiles' : 'supportFiles'] += bundle.length - 1;
      exportedVersions.set(ref.skillId, ref.version);
    }
    return exportedVersions;
  }

  function addRecords(id, category, kind, exported) {
    if (exported === null) {
      gaps.push({ agentId: id, category, reason: 'unavailable' });
      return 'unavailable';
    }
    if (id !== exported.agentId) invalidInventory();
    const entries = new Map();
    for (const item of exported.records) {
      const { id: sourceId, text } = item;
      if (item.site && !/^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*[a-z0-9-]+(?::[0-9]{1,5})?\/?$/i.test(item.site)) {
        throw new MemobotError('INVALID_EXPORT', 'O campo site da memória deve conter somente um host ou uma origem.');
      }
      const metadata = { sourceId, inclusion: item.inclusion, site: item.site };
      const serialized = JSON.stringify(metadata).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
      const content = `<!-- openbot ${serialized} -->\n\n${text}`;
      if (entries.has(sourceId) && entries.get(sourceId) !== content) invalidInventory();
      entries.set(sourceId, content);
    }
    for (const [sourceId, content] of entries) {
      const idHash = createHash('sha256').update(sourceId).digest('hex');
      add(id, pathFor(id, kind, idHash), content);
    }
    counts[category] += entries.size;
    return entries.size ? 'complete' : 'empty';
  }

  for (const id of [...inventory].sort()) {
    const entry = agents.get(id);
    if (!entry?.profile) {
      gaps.push({ agentId: id, category: 'profile', reason: 'unavailable' });
      coverage.push({ agentId: id, profile: 'unavailable' });
      continue;
    }
    const exportedSkills = await addSkills(id, entry.skills, 'skills');
    const profile = {
      schemaVersion: 1, id, name: entry.profile.name, description: entry.profile.description,
      metadata: { openbot: { title: entry.profile.title, localSkills: profileSkills(entry.skills, exportedSkills) } },
    };
    if (exportedSkills !== null) {
      add(id, pathFor(id, 'profile'), jsonDocument(profile));
      counts.profiles += 1;
    }

    const instructions = await readSource(roots.agents, [id, 'AGENTS.md'], documentLimit);
    if (instructions === null) {
      gaps.push({ agentId: id, category: 'instructions', reason: 'unavailable' });
    } else {
      add(id, pathFor(id, 'instructions'), decodeText(instructions));
      counts.instructions += 1;
    }
    coverage.push({
      agentId: id, profile: exportedSkills === null ? 'preserved' : 'complete',
      instructions: instructions === null ? 'unavailable' : 'complete',
      skills: skillCoverage(entry.skills, exportedSkills),
      memories: addRecords(id, 'memories', 'memory', entry.memories),
      learnings: addRecords(id, 'learnings', 'learning', entry.learnings),
    });
  }

  const exportedCatalog = await addSkills(catalogId, input.publishedSkills, 'publishedSkills');
  if (exportedCatalog !== null) {
    add(catalogId, pathFor(catalogId, 'profile'), jsonDocument({
      schemaVersion: 1, id: catalogId, name: 'Catálogo de skills locais do OpenBot',
      metadata: { openbot: { catalog: true, publishedSkills: [...input.publishedSkills].sort((a, b) => by(a.slug, b.slug))
        .map(ref => ({ ...ref, exportedVersion: exportedCatalog.get(ref.skillId) ?? null })) } },
    }));
  }
  const catalog = skillCoverage(input.publishedSkills, exportedCatalog);
  const documents = [...docs.values()].sort((a, b) => by(a.path, b.path));
  const files = documents.map(({ path, content }) => ({ path, sha256: createHash('sha256').update(content).digest('hex') }));
  const digest = createHash('sha256').update(JSON.stringify({ coverage, catalog, gaps, agentFolders: [...agentFolders], files }))
    .digest('hex');
  return { documents, files, digest, counts, coverage, catalog, gaps, agentFolders };
}

function skillCoverage(references, exported) {
  if (exported === null) return 'unavailable';
  if (references.length === 0) return 'empty';
  return references.length === exported.size ? 'complete' : 'partial';
}

function profileSkills(skills, exported) {
  return skills === null ? undefined : [...skills].sort((a, b) => by(a.slug, b.slug))
    .map(({ skillId, slug, version, enabled }) => ({
      skillId, slug, installedVersion: version, enabled, exportedVersion: exported.get(skillId) ?? null,
    }));
}

function jsonDocument(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function unique(items, keyFor, onDuplicate) {
  const itemsByKey = new Map();
  for (const item of items) {
    const key = keyFor(item);
    if (itemsByKey.has(key)) onDuplicate();
    itemsByKey.set(key, item);
  }
  return itemsByKey;
}

function invalidInventory() {
  throw new MemobotError('INCONSISTENT_EXPORT', 'O manifesto contém vínculos ausentes, duplicados ou conflitantes.');
}
