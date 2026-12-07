import { createHash } from 'node:crypto';
import { assignAgentFolders } from './agent-slug.js';
import { assertBlobSize, assertSafeBlob, gitBlobSha, hasPortableFrontMatter, MemobotError, parsePortableRecord,
  pathFor, renderPortableRecord, sha, validateContent, validatePortableRecord } from './model.js';
import { isHolderSnapshot, projectHolderSnapshot } from './holder-export.js';
import { confirmHolderApply } from './holder-approval.js';
import { readAgentLayout } from './remote-layout.js';
import { projectDailySnapshot, projectSnapshot } from './sync-export.js';
import { invalidMove, layoutChange, portableSchemaChange, readMoveFiles, syncDocument } from './sync-moves.js';

const maxCommitBytes = 8 * 1024 * 1024;

export async function runSync({ input, roots, scan, github, dryRun, allowPartial, daily = false,
  expectedHead, expectedDigest, expectedBatch, receipt, confirmHolder = confirmHolderApply }) {
  if (!dryRun && (!github || !sha.safeParse(expectedHead).success ||
      typeof expectedBatch !== 'string' || !/^[a-f0-9]{64}$/.test(expectedBatch))) {
    throw new MemobotError('PREVIEW_REQUIRED', 'A gravação exige o head e o hash do lote informados na prévia remota.');
  }
  const holder = isHolderSnapshot(input);
  if (holder && daily) throw new MemobotError('INCOMPLETE_EXPORT', 'A rodada diária não recebe documentos privados de titulares.');
  const projection = holder ? projectHolderSnapshot(input) : await (daily ? projectDailySnapshot : projectSnapshot)(input, roots);
  const { documents, files, agentFolders, ...report } = projection;
  await scan(documents);
  if (expectedDigest && report.digest !== expectedDigest) {
    throw new MemobotError('EXPORT_CONFLICT', 'O conteúdo ou a cobertura mudou após a prévia.');
  }
  if (!holder && !daily && !dryRun && report.gaps.length && !allowPartial) {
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
  const configValue = JSON.parse(validateContent(config, priorConfig, 'exemplo'));
  if (holder && documents.length && configValue.agentLayout !== 'name-slug') {
    throw new MemobotError('LAYOUT_CHANGE_REQUIRED', 'Conclua a migração de pastas antes da exportação de um titular.');
  }
  const marker = holder ? (documents.length ? portableSchemaChange(priorConfig) : null) : layoutChange(priorConfig);
  const previous = await readAgentLayout(snapshot, github, signal);
  const { moves, targetDocuments } = holder ? holderTargets(documents, previous, report.agentId) :
    await inventoryTargets(documents, agentFolders, previous, snapshot);

  const changes = [];
  const plan = [];
  if (moves.length) {
    await stageMoves({ github, snapshot, signal, moves, previous, changes, plan });
  } else if (!holder || !marker) {
    const entries = await snapshot.bulkEntries(targetDocuments.map(doc => doc.path));
    for (const doc of targetDocuments) {
      const entry = entries.get(doc.path);
      const current = entry === null ? null : assertSafeBlob(entry).sha;
      if (current === doc.revision) continue;
      const content = holder ? (entry === null ? doc.content : await preserveCreated(doc, github, entry, signal)) :
        await inventoryContent(doc, entry, configValue.schemaVersion, github, signal);
      const revision = gitBlobSha(content);
      if (current === revision) continue;
      changes.push({ path: doc.path, content });
      plan.push({ path: doc.path, action: current === null ? 'add' : 'update', revision });
    }
  }
  if (marker) {
    changes.push({ path: config.path, content: marker });
    plan.push({ path: config.path, action: holder ? 'schema' : 'layout', revision: gitBlobSha(marker), defaultsPreserved: true,
      sourceSha256: sha256(priorConfig), destinationSha256: sha256(marker) });
  }
  const size = changes.reduce((total, { content }) => total + encodedSize(content), 0);
  if (size > maxCommitBytes) {
    throw new MemobotError('COMMIT_TOO_LARGE', 'O lote ultrapassa o limite para um único commit.');
  }
  const message = [moves.length ? 'Move pastas de agentes do OpenBot.' : 'Sincroniza o estado do OpenBot.', '',
    ...plan.map(({ action, path, from }) => action === 'move' ? `R ${from} -> ${path}` :
      `${action === 'add' ? 'A' : 'M'} ${path}`)].join('\n');
  const destination = holder ? { repository: github.settings?.repository, branch: github.settings?.branch,
    ...(github.settings?.repositoryId === undefined ? {} : { repositoryId: github.settings.repositoryId }) } : null;
  const batchDigest = createHash('sha256').update(JSON.stringify({ ...(destination ? { destination } : {}),
    head, digest: report.digest, plan, message })).digest('hex');
  if (expectedBatch && expectedBatch !== batchDigest) {
    throw new MemobotError('EXPORT_CONFLICT', 'O lote de gravação mudou após a prévia.');
  }
  const operationId = `sync ${batchDigest}`;
  if (changes.length > 0) {
    await scan([...changes.map(({ path, content }) => ({ path, content })),
      { path: 'commit-message.txt', content: `memobotserv: ${operationId}\n\n${message}` }]);
  }
  const deferred = moves.length ? 'move-folders' : holder && marker ? 'promote-schema' : null;
  const result = { ...scanned, head, batchDigest, plan, ...(destination ? { destination } : {}),
    ...(deferred ? { operation: deferred, syncDeferred: true } : {}),
    status: dryRun ? 'preview' : 'unchanged' };
  if (dryRun || changes.length === 0) return result;
  if (holder) await confirmHolder(result);
  const commit = await github.commit(head, changes, operationId, undefined, message);
  return { ...result, head: commit, previousHead: head, status: 'committed' };
}

function holderTargets(documents, previous, agentId) {
  if (documents.length === 0) return { moves: [], targetDocuments: [] };
  const folder = previous.get(agentId);
  if (!folder) throw new MemobotError('AGENT_PROFILE_REQUIRED', 'Registre primeiro o perfil do titular no repositório privado.');
  const oldPrefix = 'agents/' + agentId + '/';
  const targetDocuments = documents.map(doc => ({ ...doc, path: 'agents/' + folder + '/' + doc.path.slice(oldPrefix.length) }));
  return { moves: [], targetDocuments };
}

async function inventoryTargets(documents, agentFolders, previous, snapshot) {
  const occupied = new Map([...await snapshot.agentProfiles()].map(([folder]) => [folder.toLowerCase(), null]));
  for (const [id, folder] of previous) occupied.set(folder.toLowerCase(), id);
  for (const id of previous.keys()) if (!occupied.has(id)) occupied.set(id, id);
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
  return { moves, targetDocuments };
}

async function inventoryContent(doc, entry, schemaVersion, github, signal) {
  const [, folder, relative] = /^agents\/([^/]+)\/(.+)$/.exec(doc.path);
  const target = syncDocument(folder, relative);
  if (!target) return doc.content;
  if (schemaVersion === 2 && (target.kind === 'memory' || target.kind === 'learning')) {
    return validatePortableRecord(target, doc.content);
  }
  if (target.kind !== 'profile') return doc.content;
  const version = entry === null ? schemaVersion : JSON.parse(await github.readBlob(entry, signal)).schemaVersion;
  if (version !== 2) return doc.content;
  return JSON.stringify({ ...JSON.parse(doc.content), schemaVersion: 2 }, null, 2) + '\n';
}

async function preserveCreated(doc, github, entry, signal) {
  const prior = await github.readBlob(entry, signal);
  if (!hasPortableFrontMatter(prior)) return doc.content;
  const { created } = parsePortableRecord({ kind: doc.kind, id: doc.record.id }, prior);
  return renderPortableRecord({ ...doc.record, created }, doc.kind);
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
