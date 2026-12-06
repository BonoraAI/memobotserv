import { agentIdPattern, catalogFolder } from './agent-slug.js';
import { logicalId, MemobotError, validateContent } from './model.js';

const profileConcurrency = 8;

export async function readAgentLayout(snapshot, github, signal) {
  const profiles = [...await snapshot.agentProfiles()];
  const folders = new Map();
  for (let start = 0; start < profiles.length; start += profileConcurrency) {
    const batch = profiles.slice(start, start + profileConcurrency);
    const results = await Promise.allSettled(batch.map(async ([folder, profile]) => {
      if (profile === null) return null;
      if (!logicalId.safeParse(folder).success) throw layoutConflict();
      const content = await github.readBlob(profile, signal);
      let id;
      try {
        id = JSON.parse(content)?.id;
      } catch {
        throw new MemobotError('INVALID_CONTENT', 'O perfil remoto deve conter JSON válido.');
      }
      validateContent({ kind: 'profile' }, content, id);
      // Só um agente OpenBot pode trocar a pasta do próprio ID por um slug.
      if (id !== folder && (!agentIdPattern.test(id) || agentIdPattern.test(folder) || folder === catalogFolder)) {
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

export function layoutConflict() {
  return new MemobotError('REMOTE_PATH_CONFLICT', 'A identidade do agente é ambígua ou incompatível com a pasta remota.');
}
