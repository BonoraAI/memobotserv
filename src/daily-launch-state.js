import { lstat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MemobotError } from './model.js';

export function dailyLaunchState(directory) {
  const pending = join(directory, 'pending-write.json');
  const incident = join(directory, 'preview-hold.json');

  return {
    async requireAvailable(runId) {
      await requireIdle();
      if (await exists(attempt(runId))) consumed();
    },
    requireIdle,
    holdPreview: checkpoint => hold(incident, checkpoint),
    async reserve({ runId, head, batchDigest }) {
      await hold(pending, { runId, head, batchDigest });
      try {
        if (await exists(incident)) suspended();
        await writeFile(attempt(runId), '', { flag: 'wx', mode: 0o600, flush: true });
      } catch (error) {
        await unlink(pending);
        if (error.code === 'EEXIST') consumed();
        throw error;
      }
      return () => unlink(pending);
    },
  };

  async function requireIdle() {
    if (await exists(pending) || await exists(incident)) suspended();
  }

  async function hold(path, checkpoint) {
    try {
      await writeFile(path, JSON.stringify(checkpoint) + '\n',
        { flag: 'wx', mode: 0o600, flush: true });
    } catch (error) {
      if (error.code === 'EEXIST') suspended();
      throw error;
    }
  }

  function attempt(runId) {
    if (!/^daily-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId)) {
      throw new MemobotError('INVALID_RECEIPT', 'O identificador da rodada é inválido.');
    }
    return join(directory, 'attempt-' + runId);
  }
}

async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function suspended() {
  throw new MemobotError('WRITE_HELD', 'Aguarde a conferência da sincronização anterior.');
}

function consumed() {
  throw new MemobotError('ROUND_USED', 'Esta rodada já foi usada pelo launcher.');
}
