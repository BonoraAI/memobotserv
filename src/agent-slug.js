import { logicalId } from './model.js';

export const catalogFolder = 'openbot-local-skill-catalog';
export const agentIdPattern = /^agent-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

const folderLimit = 64;
const compareById = (a, b) => (a.id < b.id ? -1 : Number(a.id > b.id));

export function agentFolderBase(name) {
  const base = name.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, folderLimit).replace(/-$/, '');
  return logicalId.safeParse(base).success ? base : 'agente';
}

export function assignAgentFolders(profiles, { occupied = new Map(), previous = new Map() } = {}) {
  const sorted = profiles.map(({ id, name }) => ({ id, base: agentFolderBase(name), tail: id.slice(-8) })).sort(compareById);
  const counts = new Map();
  for (const { base } of sorted) counts.set(base, (counts.get(base) ?? 0) + 1);

  const owners = new Map();
  for (const [folder, id] of occupied) {
    const key = folder.toLowerCase();
    owners.set(key, folder === key && !owners.has(key) ? id : null);
  }
  const claimed = new Set();
  const folders = new Map();
  const unavailable = (folder, id) => reserved(folder) || claimed.has(folder) ||
    (owners.has(folder) && owners.get(folder) !== id);

  function claim(id, folder) {
    claimed.add(folder);
    folders.set(id, folder);
  }

  for (const { id, base, tail } of sorted) {
    const folder = previous.get(id);
    if (typeof folder === 'string' && matchesBase(folder, base, tail) && !unavailable(folder, id)) claim(id, folder);
  }

  for (const { id, base } of sorted) {
    if (!folders.has(id) && counts.get(base) === 1 && !unavailable(base, id)) claim(id, base);
  }

  for (const { id, base, tail } of sorted) {
    if (folders.has(id)) continue;
    let folder = withSuffix(base, tail);
    for (let attempt = 2; unavailable(folder, id); attempt += 1) {
      folder = withSuffix(base, `${tail}-${attempt}`);
    }
    claim(id, folder);
  }
  return new Map(sorted.map(({ id }) => [id, folders.get(id)]));
}

function reserved(folder) {
  return folder === catalogFolder || agentIdPattern.test(folder);
}

function matchesBase(folder, base, tail) {
  if (folder === base) return true;
  const suffix = new RegExp(`-${tail}(?:-(?:[2-9]|[1-9][0-9]+))?$`).exec(folder)?.[0].slice(1);
  return suffix !== undefined && folder === withSuffix(base, suffix);
}

function withSuffix(base, suffix) {
  const stem = base.slice(0, folderLimit - suffix.length - 1).replace(/-$/, '');
  return `${stem}-${suffix}`;
}
