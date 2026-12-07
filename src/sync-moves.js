import { isDeepStrictEqual } from 'node:util';
import { agentIdPattern, catalogFolder } from './agent-slug.js';
import { assertSafeBlob, gitBlobSha, identify, logicalId, MemobotError, pathFor, validateContent } from './model.js';
import { readAgentLayout } from './remote-layout.js';

export const layoutMarker = 'name-slug';
const config = pathFor('exemplo', 'config');

export function syncDocument(folder, relative) {
  if (!logicalId.safeParse(folder).success || typeof relative !== 'string') return null;
  if (relative === 'profile.json' || relative === 'instructions.md') {
    return pathFor(folder, relative === 'profile.json' ? 'profile' : 'instructions');
  }
  const [category, ...parts] = relative.split('/');
  const kind = { memories: 'memory', learnings: 'learning', skills: parts.at(-1) === 'SKILL.md' ? 'skill' : 'skill_file' }[category];
  return typeof kind === 'string' ? identify(folder, kind, parts.join('/')) : null;
}

export function syncPath(path) {
  if (typeof path !== 'string') return false;
  const [, folder, relative] = /^agents\/([^/]+)\/(.+)$/.exec(path) ?? [];
  return syncDocument(folder, relative)?.path === path;
}

export function invalidMove() {
  throw new MemobotError('UNSAFE_MOVE', 'A movimentação em lote não comprovou a identidade, a árvore completa ou a igualdade dos arquivos.');
}

export function layoutChange(content) {
  const current = JSON.parse(validateContent(config, content, 'exemplo'));
  return current.agentLayout === layoutMarker ? null : JSON.stringify({ ...current, agentLayout: layoutMarker }, null, 2) + '\n';
}

export function portableSchemaChange(content) {
  const current = JSON.parse(validateContent(config, content, 'exemplo'));
  return current.schemaVersion === 1 && current.agentLayout === layoutMarker ?
    JSON.stringify({ ...current, schemaVersion: 2 }, null, 2) + '\n' : null;
}

export async function readMoveFiles(snapshot, folder) {
  const files = new Map();
  const directories = new Set();
  const seen = new Set();
  for (const entry of await snapshot.agentFiles(folder)) {
    if (typeof entry.path !== 'string' || !entry.path) invalidMove();
    const key = entry.path.toLowerCase();
    if (seen.has(key)) invalidMove();
    seen.add(key);
    if (entry.type === 'tree' && entry.mode === '040000') {
      directories.add(entry.path);
      continue;
    }
    if (!syncDocument(folder, entry.path)) invalidMove();
    files.set(entry.path, assertSafeBlob(entry));
    if (files.size > 16_000) invalidMove();
  }
  const required = new Set();
  for (const path of files.keys()) {
    let parent = path.lastIndexOf('/');
    while (parent !== -1) {
      required.add(path.slice(0, parent));
      parent = path.lastIndexOf('/', parent - 1);
    }
  }
  if (!files.has('profile.json') || directories.size !== required.size ||
      [...directories].some(path => !required.has(path))) invalidMove();
  return files;
}

// Independently check precisely the changes that GitHub.commit will serialize.
export async function assertLayoutWrite(github, head, changes, signal) {
  const snapshot = await github.snapshot(head, signal);
  const groups = new Map();
  const additions = new Map();
  const seen = new Set();
  for (const { path, content, move } of changes) {
    const key = path.toLowerCase();
    if (seen.has(key) || (path !== config.path && !syncPath(path))) invalidMove();
    seen.add(key);
    if (content !== null) {
      additions.set(path, content);
      continue;
    }
    const [, from, relative] = /^agents\/([^/]+)\/(.+)$/.exec(path) ?? [];
    const [, to, targetRelative] = /^agents\/([^/]+)\/(.+)$/.exec(move?.to ?? '') ?? [];
    if (!agentIdPattern.test(move?.id ?? '') || !from || !to || from === to || relative !== targetRelative ||
        from === catalogFolder || to === catalogFolder || agentIdPattern.test(to) ||
        (agentIdPattern.test(from) && from !== move.id) || !syncPath(move.to)) invalidMove();
    const group = groups.get(from) ?? { id: move.id, to, paths: new Set() };
    if (group.to !== to || group.id !== move.id) invalidMove();
    group.paths.add(relative);
    groups.set(from, group);
  }

  const marker = additions.get(config.path);
  if (marker !== undefined) {
    const entry = await snapshot.entry(config.path, true);
    if (!entry) invalidMove();
    const prior = await github.readBlob(entry, signal);
    const expected = layoutChange(prior) ?? portableSchemaChange(prior);
    if (!expected || !isDeepStrictEqual(JSON.parse(validateContent(config, marker, 'exemplo')), JSON.parse(expected))) invalidMove();
    additions.delete(config.path);
  }
  if (!groups.size) return;
  if (new Set([...groups.values()].map(group => group.id)).size !== groups.size ||
      new Set([...groups.values()].map(group => group.to)).size !== groups.size) invalidMove();
  const identities = await readAgentLayout(snapshot, github, signal);
  const checkGroup = async ([from, { id, to, paths }]) => {
    if (identities.get(id) !== from || await snapshot.entry('agents/' + to, true)) invalidMove();
    const files = await readMoveFiles(snapshot, from);
    if (files.size !== paths.size) invalidMove();
    for (const [relative, entry] of files) {
      const destination = 'agents/' + to + '/' + relative;
      const content = additions.get(destination);
      if (!paths.has(relative) || typeof content !== 'string' || gitBlobSha(content) !== entry.sha) invalidMove();
      validateContent(syncDocument(to, relative), content, id);
      additions.delete(destination);
    }
  };
  const entries = [...groups];
  for (let start = 0; start < entries.length; start += 8) {
    const outcomes = await Promise.allSettled(entries.slice(start, start + 8).map(checkGroup));
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw failure.reason;
  }
  if (additions.size) invalidMove();
}
