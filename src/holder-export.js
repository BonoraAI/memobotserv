import { createHash } from 'node:crypto';
import { z } from 'zod';
import { agentIdPattern } from './agent-slug.js';
import { gitBlobSha, logicalId, MemobotError, pathFor, renderPortableRecord } from './model.js';

const agentId = z.string().length(42).regex(agentIdPattern);
const record = z.strictObject({
  id: logicalId, created: z.string().max(40), source: z.string().max(24), scope: z.string().max(512),
  body: z.string().max(128 * 1024), inclusion: z.enum(['essential', 'searchable']).optional(),
});
const collection = z.strictObject({
  coverage: z.enum(['complete', 'partial', 'unavailable']), entries: z.array(record).max(4096),
});
const holderSnapshot = z.strictObject({ schemaVersion: z.literal(2), agentId, memories: collection, learnings: collection });
const categories = [['memories', 'memory'], ['learnings', 'learning']];

export function isHolderSnapshot(value) {
  return value?.schemaVersion === 2 && Object.hasOwn(value, 'agentId');
}

export function projectHolderSnapshot(value, expectedAgentId = value?.agentId) {
  const input = holderSnapshot.safeParse(value);
  if (!input.success) invalidExport();
  const holder = input.data;
  if (holder.agentId !== expectedAgentId) {
    throw new MemobotError('HOLDER_MISMATCH', 'A exportação deve pertencer ao titular indicado na sessão OpenBot.');
  }
  const documents = [];
  const counts = { agents: 1, memories: 0, learnings: 0 };
  const coverage = { agentId: holder.agentId };
  const gaps = [];
  let bytes = 0;

  for (const [category, kind] of categories) {
    const { coverage: status, entries } = holder[category];
    coverage[category] = status;
    if (status !== 'complete') {
      if (entries.length) invalidExport();
      gaps.push({ agentId: holder.agentId, category, reason: status });
      continue;
    }
    const complete = new Map();
    for (const entry of entries) {
      if (kind === 'learning' && entry.source === 'native-memory') invalidExport();
      const { path } = pathFor(holder.agentId, kind, entry.id);
      const content = renderPortableRecord(entry, kind);
      const current = complete.get(path);
      if (current !== undefined) {
        if (current !== content) invalidExport();
        continue;
      }
      bytes += Buffer.byteLength(content);
      if (bytes > 2 * 1024 * 1024) throw new MemobotError('EXPORT_TOO_LARGE', 'A exportação do titular excede 2 MiB.');
      complete.set(path, content);
      documents.push({ path, kind, record: entry, content, revision: gitBlobSha(content) });
    }
    counts[category] = complete.size;
  }

  documents.sort((left, right) => left.path < right.path ? -1 : Number(left.path > right.path));
  const files = documents.map(({ path, content }) => ({ path, sha256: createHash('sha256').update(content).digest('hex') }));
  const digest = createHash('sha256').update(JSON.stringify({ schemaVersion: 2, coverage, files })).digest('hex');
  return { agentId: holder.agentId, documents, files, digest, counts, coverage: [coverage], gaps };
}

function invalidExport() {
  throw new MemobotError('INVALID_EXPORT', 'A exportação do titular é inválida ou contém entradas sem cobertura concluída.');
}
