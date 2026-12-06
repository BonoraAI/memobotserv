import { createHash } from 'node:crypto';
import { assignAgentFolders } from './agent-slug.js';
import { assertBlobSize, assertSafeBlob, gitBlobSha, MemobotError, pathFor, sha, validateContent } from './model.js';
import { readAgentLayout } from './remote-layout.js';
import { projectDailySnapshot, projectSnapshot } from './sync-export.js';
import { invalidMove, layoutChange, readMoveFiles, syncDocument } from './sync-moves.js';

const maxCommitBytes = 8 * 1024 * 1024;

export async function runSync({ input, roots, scan, github, dryRun, allowPartial, daily = false, expectedHead, expectedDigest, expectedBatch, receipt }) {
  if (!dryRun && (!github || !sha.safeParse(expectedHead).success ||
      typeof expectedBatch !== 'string' || !/^[a-f0-9]{64}$/.test(expectedBatch))) {
    throw new MemobotError('PREVIEW_REQUIRED', 'A gravação exige o head e o hash do lote informados na prévia remota.');
  }
  const project = daily ? projectDailySnapshot : projectSnapshot;
  const { documents, files, agentFolders, ...report } = await project(input, roots);
  await scan(documents);
  if (expectedDigest && report.digest !== expectedDigest) {
    throw new MemobotError('EXPORT_CONFLICT', 'O conteúdo ou a cobertura mudou após a prévia.');
  }
  if (!daily && !dryRun && report.gaps.length && !allowPartial) {
    throw new MemobotError('INCOMPLETE_EXPORT', 'A coleta está incompleta. Execute a prévia para consultar a cobertura.');
  }
  const exclusions = ['runtime-settings', 'credentials', 'third-party-skills', 'unrelated-files', 'standalone-deletions'];
  const scanned = { ...report, exclusions, secretScan: 'passed', ...(receipt ? { files } : {}) };
  if (!github && dryRun) return { ...scanned, status: 'offline-preview', documents: documents.length };

  const signal = AbortSignal.timeout(120_000);
  await github.ensurePrivate(signal);
  const head = await github.head(signal);
  if (expectedHead && expectedHead !== head) {
    throw new MemobotError('HEAD_CONFLICT', 'O branch mudou após a prévia.');
  }
  const snapshot = await github.snapshot(head, signal);
  const config = pathFor('exemplo', 'config');
  const configEntry = await snapshot.entry(config.path, true);
  if (!configEntry) throw new MemobotError('INVALID_REMOTE_SCHEMA', 'A raiz remota não contém memobot.json.');
  const priorConfig = await github.readBlob(configEntry, signal);
  const marker = layoutChange(priorConfig);
  const previous = await readAgentLayout(snapshot, github, signal);
  const occupied = new Map([...await snapshot.agentProfiles()].map(([folder]) => [folder.toLowerCase(), null]));
  for (const [id, folder] of previous) occupied.set(folder.toLowerCase(), id);

  const projected = new Map(documents.map(doc => [doc.path, doc]));
  const profiles = [];
  for (const [id, folder] of agentFolders) {
    const profile = projected.get(pathFor(folder, 'profile').path);
    if (!profile) continue;
    if (!previous.has(id) && occupied.has(id)) invalidMove();
    profiles.push({ id, name: JSON.parse(profile.content).name });
  }
  const selected = assignAgentFolders(profiles, { occupied, previous });
  const moves = [...selected].filter(([id, folder]) => previous.has(id) && previous.get(id) !== folder);
  const targetFolders = new Map([...agentFolders].map(([id, folder]) => [folder, selected.get(id) ?? previous.get(id)]));
  const targetDocuments = documents.flatMap(doc => {
    const [, folder, relative] = /^agents\/([^/]+)\/(.+)$/.exec(doc.path);
    if (!targetFolders.has(folder)) return [doc];
    const target = targetFolders.get(folder);
    return target ? [{ ...doc, path: 'agents/' + target + '/' + relative }] : [];
  });

  const changes = [];
  const plan = [];
  if (moves.length) {
    await stageMoves({ github, snapshot, signal, moves, previous, changes, plan });
  } else {
    const entries = await snapshot.bulkEntries(targetDocuments.map(doc => doc.path));
    for (const doc of targetDocuments) {
      const entry = entries.get(doc.path);
      const current = entry === null ? null : assertSafeBlob(entry).sha;
      if (current === doc.revision) continue;
      changes.push({ path: doc.path, content: doc.content });
      plan.push({ path: doc.path, action: current === null ? 'add' : 'update', revision: doc.revision });
    }
  }
  if (marker !== null) {
    changes.push({ path: config.path, content: marker });
    plan.push({ path: config.path, action: 'layout', revision: gitBlobSha(marker), defaultsPreserved: true,
      sourceSha256: sha256(priorConfig), destinationSha256: sha256(marker) });
  }
  const size = changes.reduce((total, { content }) => total + encodedSize(content), 0);
  if (size > maxCommitBytes) {
    throw new MemobotError('COMMIT_TOO_LARGE', 'O lote ultrapassa o limite para um único commit.');
  }
  const message = [moves.length ? 'Move pastas de agentes do OpenBot.' : 'Sincroniza o estado do OpenBot.', '',
    ...plan.map(({ action, path, from }) => action === 'move' ? `R ${from} -> ${path}` :
      `${action === 'add' ? 'A' : 'M'} ${path}`)].join('\n');
  const batchDigest = createHash('sha256').update(JSON.stringify({ head, digest: report.digest, plan, message })).digest('hex');
  if (expectedBatch && expectedBatch !== batchDigest) {
    throw new MemobotError('EXPORT_CONFLICT', 'O lote de gravação mudou após a prévia.');
  }
  const operationId = `sync ${batchDigest}`;
  if (changes.length > 0) {
    await scan([...changes.map(({ path, content }) => ({ path, content })),
      { path: 'commit-message.txt', content: `memobotserv: ${operationId}\n\n${message}` }]);
  }
  const result = { ...scanned, head, batchDigest, plan,
    ...(moves.length ? { operation: 'move-folders', syncDeferred: true } : {}),
    status: dryRun ? 'preview' : 'unchanged' };
  if (dryRun || changes.length === 0) return result;
  const commit = await github.commit(head, changes, operationId, undefined, message);
  return { ...result, head: commit, previousHead: head, status: 'committed' };
}

async function stageMoves({ github, snapshot, signal, moves, previous, changes, plan }) {
  const files = [];
  const readFolder = async ([id, to]) => {
    const from = previous.get(id);
    if (await snapshot.entry('agents/' + to, true)) invalidMove();
    return [...await readMoveFiles(snapshot, from)].map(([relative, entry]) => ({ id, from, to, relative, entry }));
  };
  for (let start = 0; start < moves.length; start += 8) {
    files.push(...(await readBatch(moves.slice(start, start + 8), readFolder)).flat());
    if (files.length > 16_000) invalidMove();
  }
  const size = files.reduce((total, { entry }) => {
    assertBlobSize(entry);
    return total + 4 * Math.ceil(entry.size / 3);
  }, 0);
  if (size > maxCommitBytes) {
    throw new MemobotError('COMMIT_TOO_LARGE', 'A movimentação ultrapassa o limite para um único commit.');
  }
  files.sort((a, b) => compare(a.from, b.from) || compare(a.relative, b.relative));
  const blobs = new Map();
  for (let start = 0; start < files.length; start += 8) {
    const items = await readBatch(files.slice(start, start + 8), async ({ id, from, to, relative, entry }) => {
      const path = 'agents/' + to + '/' + relative;
      const oldPath = 'agents/' + from + '/' + relative;
      if (!blobs.has(entry.sha)) blobs.set(entry.sha, github.readBlob(entry, signal));
      const source = await blobs.get(entry.sha);
      const content = validateContent(syncDocument(to, relative), source, id);
      const sourceSha256 = sha256(source);
      const destination = Buffer.from(content, 'utf8');
      const destinationSha256 = sha256(destination);
      if (destination.length !== entry.size || sourceSha256 !== destinationSha256) invalidMove();
      return { id, path, oldPath, revision: entry.sha, content, sourceSha256, destinationSha256 };
    });
    for (const { id, path, oldPath, revision, content, sourceSha256, destinationSha256 } of items) {
      changes.push({ path, content }, { path: oldPath, content: null, move: { id, to: path } });
      plan.push({ action: 'move', agentId: id, from: oldPath, path, revision, sourceSha256, destinationSha256 });
    }
  }
}

const compare = (a, b) => a < b ? -1 : Number(a > b);

async function readBatch(items, read) {
  const outcomes = await Promise.allSettled(items.map(read));
  const failure = outcomes.find(outcome => outcome.status === 'rejected');
  if (failure) throw failure.reason;
  return outcomes.map(outcome => outcome.value);
}

function encodedSize(content) {
  return content === null ? 0 : 4 * Math.ceil(Buffer.byteLength(content) / 3);
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}
