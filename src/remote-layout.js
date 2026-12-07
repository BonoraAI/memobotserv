import { agentIdPattern, catalogFolder } from './agent-slug.js';
import { logicalId, MemobotError, validateContent } from './model.js';

const profileConcurrency = 8;

export async function readAgentLayout(snapshot, github, signal) {
  const profiles = [...await snapshot.agentProfiles()];
  const occupied = new Set(profiles.map(([folder]) => folder.toLowerCase()));
  const folders = new Map();
  for (let start = 0; start < profiles.length; start += profileConcurrency) {
    const batch = profiles.slice(start, start + profileConcurrency);
    const results = await Promise.allSettled(batch.map(async ([folder, profile]) => {
      if (profile === null) return null;
      if (!logicalId.safeParse(folder).success) throw layoutConflict();
      const content = await github.readBlob(profile, signal);
      let data;
      try {
        data = JSON.parse(content);
      } catch {
        throw new MemobotError('INVALID_CONTENT', 'O perfil remoto deve conter JSON válido.');
      }
      const id = data?.id;
      validateContent({ kind: 'profile' }, content, id);
      if (!profileFitsFolder(folder, data) || (data.schemaVersion === 2 && id !== folder && occupied.has(id))) {
        throw layoutConflict();
      }
      return id;
    }));
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      if (result.value === null) continue;
      if (folders.has(result.value)) throw layoutConflict();
      folders.set(result.value, batch[index][0]);
    }
  }
  return folders;
}

export function profileFitsFolder(folder, { id, schemaVersion }) {
  if (id === folder) return true;
  return !agentIdPattern.test(folder) && id !== catalogFolder && folder !== catalogFolder &&
    (schemaVersion === 2 || agentIdPattern.test(id));
}

export function layoutConflict() {
  return new MemobotError('REMOTE_PATH_CONFLICT', 'A identidade do agente é ambígua ou incompatível com a pasta remota.');
}
