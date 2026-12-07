import { assertLayoutWrite } from './sync-moves.js';
import { MemobotError, assertSafeBlob, assertBlobSize, assertNoPrivateMaterial, gitBlobSha, logicalId, sha } from './model.js';

const origin = 'https://api.github.com';
const requestTimeoutMs = 10_000;
const MAX_COMMIT_BYTES = 8 * 1024 * 1024;
const RECONCILIATION_DEPTH = 8;
const READBACK_TIMEOUT_MS = 120_000;
const RECONCILIATION_TIMEOUT_MS = 45_000;
const TREE_READ_CONCURRENCY = 8;
const layoutProof = Symbol('layoutProof');
const verifiedLayoutRequests = new WeakMap();

export function isVerifiedLayoutRequest(options) {
  return verifiedLayoutRequests.has(options) && verifiedLayoutRequests.get(options) === options.body;
}

export const commitMutation = 'mutation MemobotCommit($input: CreateCommitOnBranchInput!) { ' +
  'createCommitOnBranch(input: $input) { commit { oid } } }';

export class GitHub {
  constructor(settings, fetchImpl = fetch, scanCommit) {
    this.settings = settings;
    this.fetch = fetchImpl;
    this.repo = '/repos/' + settings.repository;
    this.scanCommit = scanCommit;
  }

  async request(endpoint, { body, signal, proof } = {}) {
    let response;
    const perRequest = AbortSignal.timeout(requestTimeoutMs);
    const deadline = signal ? AbortSignal.any([signal, perRequest]) : perRequest;
    try {
      deadline.throwIfAborted();
      const options = {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: deadline,
        headers: {
          Accept: 'application/vnd.github+json',
          ...(this.settings.token ? { Authorization: 'Bearer ' + this.settings.token } : {}),
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'memobotserv',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      };
      if (proof === layoutProof) verifiedLayoutRequests.set(options, options.body);
      response = await this.fetch(origin + endpoint, options);
    } catch (error) {
      throw requestFailure('Falha de conexão ou tempo de espera da API do GitHub.', deadline);
    }
    if (!response.ok) {
      if (response.status === 429 || response.headers.get('retry-after') ||
          (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')) {
        throw new MemobotError('RATE_LIMIT', 'A API do GitHub limitou as chamadas. Aguarde antes de tentar novamente.');
      }
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        throw new MemobotError('GITHUB_ACCESS', 'O recurso não está disponível para a credencial configurada.');
      }
      if (response.status >= 500) {
        throw new MemobotError('GITHUB_UNAVAILABLE', 'A API do GitHub está indisponível.');
      }
      throw new MemobotError('GITHUB_ERROR', 'O GitHub rejeitou a operação HTTP ' + response.status + '.');
    }
    try {
      return await response.json();
    } catch {
      throw requestFailure('A resposta da API do GitHub foi incompleta.', deadline);
    }
  }

  async ensurePrivate(signal) {
    const { repositoryId, repository, branch } = this.settings;
    if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
      throw new MemobotError('CONFIG_ERROR', 'A configuração exige o ID numérico positivo do repositório aprovado.');
    }
    const repo = await this.request(this.repo, { signal });
    const name = repository.toLowerCase();
    if (repo?.private !== true || repo.visibility !== 'private' || repo.id !== repositoryId ||
        typeof repo.full_name !== 'string' || repo.full_name.toLowerCase() !== name ||
        typeof repo.owner?.login !== 'string' || repo.owner.login.toLowerCase() !== name.split('/')[0] ||
        typeof repo.default_branch !== 'string' || repo.default_branch !== branch) {
      throw new MemobotError('UNSAFE_REPOSITORY', 'O GitHub não confirmou o proprietário, o ID, a privacidade e o branch padrão configurados.');
    }
  }

  async head(signal) {
    const ref = await this.request(this.repo + '/git/ref/heads/' + this.settings.branch, { signal });
    if (ref.ref !== 'refs/heads/' + this.settings.branch || ref.object?.type !== 'commit') {
      throw new MemobotError('INVALID_REVISION', 'O GitHub não retornou o branch configurado.');
    }
    return checkedSha(ref.object.sha);
  }

  async requireAncestor(revision, head, signal) {
    checkedSha(revision);
    checkedSha(head);
    if (revision === head) return;
    const result = await this.request(this.repo + '/compare/' + revision + '...' + head + '?per_page=1', { signal });
    if (result.status !== 'ahead' || result.merge_base_commit?.sha !== revision) {
      throw new MemobotError('INVALID_REVISION', 'A revisão precisa pertencer ao histórico do branch configurado.');
    }
  }

  async getCommit(revision, signal) {
    const commit = await this.request(this.repo + '/git/commits/' + checkedSha(revision), { signal });
    if (commit.sha !== revision) invalidResponse();
    return { tree: checkedSha(commit.tree?.sha), message: commit.message, parents: commit.parents };
  }

  async snapshot(revision, signal) {
    const commit = await this.getCommit(revision, signal);
    return new Snapshot(this, revision, commit.tree, signal);
  }

  async readTree(revision, recursive, signal) {
    const tree = await this.request(this.repo + '/git/trees/' + checkedSha(revision) +
      (recursive ? '?recursive=1' : ''), { signal });
    if (tree.sha !== revision || tree.truncated !== false || !Array.isArray(tree.tree)) {
      throw new MemobotError('INCOMPLETE_TREE', 'A API não retornou uma árvore Git completa.');
    }
    return tree.tree;
  }

  async readBlob(entry, signal) {
    assertSafeBlob(entry);
    assertBlobSize(entry);
    const blob = await this.request(this.repo + '/git/blobs/' + entry.sha, { signal });
    if (blob.sha !== entry.sha || blob.size !== entry.size ||
        blob.encoding !== 'base64' || typeof blob.content !== 'string') invalidResponse();
    const bytes = Buffer.from(blob.content.replace(/\s/g, ''), 'base64');
    if (bytes.length !== entry.size) invalidResponse();
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new MemobotError('INVALID_CONTENT', 'O arquivo remoto deve conter texto UTF-8.');
    }
    if (gitBlobSha(content) !== entry.sha) invalidResponse();
    return content;
  }

  async commit(expectedHead, changes, operationId, signal, messageBody) {
    // Capture what will be serialized before any asynchronous validation or scan.
    changes = changes.map(({ path, content, move }) => ({ path, content, ...(move ? { move: { ...move } } : {}) }));
    const additions = [];
    const deletions = [];
    let bytes = 0;
    for (const change of changes) {
      if (change.content === null) {
        deletions.push({ path: change.path });
      } else {
        const contents = Buffer.from(change.content, 'utf8').toString('base64');
        bytes += contents.length;
        if (bytes > MAX_COMMIT_BYTES) {
          throw new MemobotError('COMMIT_TOO_LARGE', 'A alteração excede o limite de 8 MiB em Base64 por commit.');
        }
        additions.push({ path: change.path, contents });
      }
    }

    const headline = 'memobotserv: ' + operationId;
    const message = messageBody ? { headline, body: messageBody } : { headline };
    const commitMessage = messageBody ? `${headline}\n\n${messageBody}` : headline;
    const payload = changes.map(({ path, content }) => ({ path, content }));
    payload.push({ path: 'commit-message.txt', content: commitMessage });
    for (const { path, content } of payload) {
      assertNoPrivateMaterial(path);
      if (content !== null) assertNoPrivateMaterial(content);
    }
    if (messageBody && !this.scanCommit) {
      throw new MemobotError('SCANNER_UNAVAILABLE', 'O commit de sincronização exige uma varredura do conteúdo final.');
    }
    if (this.scanCommit) await this.scanCommit(payload);
    let proof;
    if (messageBody && changes.some(change => change.content === null || change.path === 'memobot.json')) {
      await assertLayoutWrite(this, expectedHead, changes, AbortSignal.timeout(READBACK_TIMEOUT_MS));
      proof = layoutProof;
    } else if (this.scanCommit && deletions.length > 0) {
      throw new MemobotError('UNSAFE_MOVE', 'A sincronização exige uma movimentação verificada antes de remover um caminho.');
    }
    const body = {
      query: commitMutation,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: this.settings.repository, branchName: this.settings.branch },
          expectedHeadOid: expectedHead,
          message,
          fileChanges: { additions, deletions },
        },
      },
    };
    await this.ensurePrivate(signal);
    let result;
    try {
      result = await this.request('/graphql', { body, signal, proof });
    } catch (error) {
      if (error.code !== 'GITHUB_UNAVAILABLE') throw error;
      return this.reconcile(expectedHead, changes, commitMessage, Boolean(messageBody));
    }
    const oid = result?.data?.createCommitOnBranch?.commit?.oid;
    if (sha.safeParse(oid).success) return this.verifyCommit(oid, expectedHead, changes, commitMessage, Boolean(messageBody));
    if (result?.errors?.length) {
      const latestHead = await this.head(signal).catch(() => undefined);
      if (latestHead && latestHead !== expectedHead) {
        const latest = await this.getCommit(latestHead, signal).catch(() => undefined);
        if (matchesOperation(latest, expectedHead, commitMessage)) {
          return this.verifyCommit(latestHead, expectedHead, changes, commitMessage, Boolean(messageBody));
        }
        const rejected = result.data?.createCommitOnBranch === null && result.errors.every(error =>
          error.type === 'STALE_DATA' || error.extensions?.code === 'STALE_DATA');
        if (rejected) throw new MemobotError('HEAD_CONFLICT', 'O branch avançou antes de gravar.');
      }
      if (latestHead === expectedHead && result.data?.createCommitOnBranch === null &&
          result.errors.every(error => ['FORBIDDEN', 'NOT_FOUND', 'UNPROCESSABLE', 'VALIDATION'].includes(error.type))) {
        throw new MemobotError('GITHUB_WRITE_REJECTED', 'O GitHub rejeitou o commit. Verifique as permissões e as regras do branch.');
      }
    }
    return this.reconcile(expectedHead, changes, commitMessage, Boolean(messageBody));
  }

  async verifyCommit(oid, expectedHead, changes, message, bulk) {
    const signal = AbortSignal.timeout(bulk ? READBACK_TIMEOUT_MS : 30_000);
    let stage = 'verify_repository';
    try {
      await this.ensurePrivate(signal);
      stage = 'verify_branch';
      const currentHead = await this.head(signal);
      await this.requireAncestor(oid, currentHead, signal);
      stage = 'verify_commit';
      const commit = await this.getCommit(oid, signal);
      if (!matchesOperation(commit, expectedHead, message)) {
        invalidResponse();
      }
      const snapshot = new Snapshot(this, oid, commit.tree, signal);
      stage = 'verify_tree';
      if (changes.some(change => change.move)) {
        const previous = await this.snapshot(expectedHead, signal);
        await verifyMovedTrees(previous, snapshot, changes);
        return oid;
      }
      const entries = bulk ? await snapshot.bulkEntries(changes.map(change => change.path)) : null;
      for (const change of changes) {
        stage = 'verify_tree';
        const entry = entries ? entries.get(change.path) : await snapshot.entry(change.path);
        stage = 'verify_hashes';
        if (change.content === null ? entry !== null : assertSafeBlob(entry).sha !== gitBlobSha(change.content)) {
          invalidResponse();
        }
      }
      return oid;
    } catch (error) {
      return writeUnknown(stage, readbackReason(error, signal));
    }
  }

  async reconcile(expectedHead, changes, message, bulk) {
    const signal = AbortSignal.timeout(bulk ? RECONCILIATION_TIMEOUT_MS : requestTimeoutMs);
    let stage = 'reconcile_repository';
    let matched;
    try {
      await this.ensurePrivate(signal);
      stage = 'reconcile_branch';
      let oid = await this.head(signal);
      stage = 'reconcile_history';
      for (let depth = 0; oid && oid !== expectedHead && depth < RECONCILIATION_DEPTH; depth += 1) {
        const commit = await this.getCommit(oid, signal);
        if (matchesOperation(commit, expectedHead, message)) {
          matched = oid;
          break;
        }
        oid = commit.parents?.[0]?.sha;
      }
    } catch (error) {
      return writeUnknown(stage, readbackReason(error, signal));
    }
    if (!matched) return writeUnknown(stage, 'COMMIT_NOT_FOUND');
    return this.verifyCommit(matched, expectedHead, changes, message, bulk);
  }
}

async function verifyMovedTrees(previous, current, changes) {
  const moves = new Map();
  for (const { path, move } of changes) {
    if (move) moves.set(path.split('/')[1], move.to.split('/')[1]);
  }
  const [parent, committed] = await Promise.all([previous.tree(previous.root), current.tree(current.root)]);
  const newConfig = changes.find(change => change.path === 'memobot.json');
  const ignored = new Set(newConfig ? ['agents', 'memobot.json'] : ['agents']);
  verifySameEntries(parent, committed, ignored);
  if (newConfig && assertSafeBlob(findEntry(committed, 'memobot.json', true)).sha !== gitBlobSha(newConfig.content)) invalidResponse();

  const [oldFolders, newFolders] = await Promise.all([
    previous.tree(treeOid(findEntry(parent, 'agents', true))),
    current.tree(treeOid(findEntry(committed, 'agents', true))),
  ]);
  for (const [from, to] of moves) {
    if (findEntry(oldFolders, to, true) || findEntry(newFolders, from, true) ||
        treeOid(findEntry(oldFolders, from, true)) !== treeOid(findEntry(newFolders, to, true))) invalidResponse();
  }
  verifySameEntries(oldFolders, newFolders, new Set([...moves.keys(), ...moves.values()]));
}

function verifySameEntries(before, after, excluded) {
  const expected = new Map();
  for (const entry of before) {
    if (typeof entry.path !== 'string' || expected.has(entry.path)) invalidResponse();
    if (!excluded.has(entry.path)) expected.set(entry.path, entry);
  }
  for (const entry of after) {
    if (excluded.has(entry.path)) continue;
    const prior = expected.get(entry.path);
    if (!prior || prior.sha !== entry.sha || prior.mode !== entry.mode || prior.type !== entry.type) invalidResponse();
    expected.delete(entry.path);
  }
  if (expected.size) invalidResponse();
}

class Snapshot {
  constructor(github, revision, root, signal) {
    this.github = github;
    this.revision = revision;
    this.root = root;
    this.signal = signal;
    this.treeCache = new Map();
    this.treeReads = 0;
    this.treeQueue = [];
  }

  tree(oid, recursive = false) {
    const key = oid + ':' + recursive;
    if (!this.treeCache.has(key)) {
      this.treeCache.set(key, this.readTree(oid, recursive));
    }
    return this.treeCache.get(key);
  }

  async readTree(oid, recursive) {
    if (this.treeReads === TREE_READ_CONCURRENCY) {
      await new Promise(resolve => this.treeQueue.push(resolve));
    } else {
      this.treeReads += 1;
    }
    try {
      return await this.github.readTree(oid, recursive, this.signal);
    } finally {
      const next = this.treeQueue.shift();
      if (next) next();
      else this.treeReads -= 1;
    }
  }

  async entry(path, checkCase = false) {
    const segments = path.split('/');
    let oid = this.root;
    for (const segment of segments.slice(0, -1)) {
      const tree = findEntry(await this.tree(oid), segment, checkCase);
      if (!tree) return null;
      oid = treeOid(tree);
    }
    return findEntry(await this.tree(oid), segments.at(-1), checkCase);
  }

  async filesUnder(path) {
    const entry = await this.entry(path);
    if (!entry) return [];
    return this.tree(treeOid(entry), true);
  }

  agentProfiles() {
    return this.profileCache ??= this.readAgentProfiles();
  }

  async readAgentProfiles() {
    const root = await this.entry('agents', true);
    if (!root) return new Map();
    const oid = treeOid(root);
    const entries = await this.tree(oid);
    const profiles = new Map();
    const seen = new Set();
    for (const entry of entries) {
      if (typeof entry.path !== 'string') invalidResponse();
      const folder = entry.path.toLowerCase();
      if (!logicalId.safeParse(folder).success) continue;
      if (seen.has(folder)) {
        throw new MemobotError('REMOTE_PATH_CONFLICT', 'Há uma colisão de maiúsculas e minúsculas no caminho remoto.');
      }
      seen.add(folder);
      profiles.set(entry.path, null);
    }
    try {
      const recursive = await this.tree(oid, true);
      for (const entry of recursive) {
        if (typeof entry.path !== 'string') invalidResponse();
        const parts = entry.path.split('/');
        if (parts.length !== 2 || parts[1].toLowerCase() !== 'profile.json' || !profiles.has(parts[0])) continue;
        if (parts[1] !== 'profile.json' || profiles.get(parts[0]) !== null) {
          throw new MemobotError('REMOTE_PATH_CONFLICT', 'Há um perfil remoto com nome ambíguo.');
        }
        profiles.set(parts[0], entry);
      }
    } catch (error) {
      if (error.code !== 'INCOMPLETE_TREE') throw error;
      await parallelReads(entries.filter(entry => profiles.has(entry.path) && entry.type === 'tree'), async entry => {
        profiles.set(entry.path, findEntry(await this.tree(treeOid(entry)), 'profile.json', true));
      });
    }
    return profiles;
  }

  async agentFiles(folder) {
    const root = await this.entry('agents/' + folder, true);
    if (!root) return [];
    const oid = treeOid(root);
    try {
      return await this.tree(oid, true);
    } catch (error) {
      if (error.code !== 'INCOMPLETE_TREE') throw error;
    }
    const files = [];
    let directories = [{ oid, prefix: '', depth: 0 }];
    while (directories.length > 0) {
      const next = [];
      await parallelReads(directories, async ({ oid, prefix, depth }) => {
        for (const entry of await this.tree(oid)) {
          if (!entry.path || typeof entry.path !== 'string' || entry.path.includes('/')) invalidResponse();
          const path = prefix + entry.path;
          if (entry.type === 'tree') {
            if (depth >= 8) invalidResponse();
            next.push({ oid: treeOid(entry), prefix: path + '/', depth: depth + 1 });
          }
          files.push({ ...entry, path });
        }
      });
      directories = next;
    }
    return files;
  }

  async bulkEntries(paths) {
    let tree;
    try {
      tree = await this.tree(this.root, true);
    } catch (error) {
      if (error.code !== 'INCOMPLETE_TREE') throw error;
      return this.entriesByDirectory(paths);
    }
    const entries = new Map();
    for (const entry of tree) {
      if (typeof entry.path !== 'string') invalidResponse();
      const key = entry.path.toLowerCase();
      if (entries.has(key)) entries.set(key, false);
      else entries.set(key, entry);
    }
    const results = new Map();
    for (const path of paths) {
      let prefix = '';
      for (const segment of path.split('/')) {
        prefix = prefix ? `${prefix}/${segment}` : segment;
        const entry = entries.get(prefix.toLowerCase());
        if (entry === false || (entry && entry.path !== prefix)) {
          throw new MemobotError('REMOTE_PATH_CONFLICT', 'Há uma colisão de maiúsculas e minúsculas no caminho remoto.');
        }
        if (entry && prefix !== path) treeOid(entry);
        if (prefix === path) results.set(path, entry ?? null);
      }
    }
    return results;
  }

  async entriesByDirectory(paths) {
    const controller = new AbortController();
    const signal = this.signal ? AbortSignal.any([this.signal, controller.signal]) : controller.signal;
    const fallback = new Snapshot(this.github, this.revision, this.root, signal);
    const entries = new Map();
    let next = 0;
    const read = async () => {
      while (next < paths.length) {
        signal.throwIfAborted();
        const path = paths[next++];
        try {
          entries.set(path, await fallback.entry(path, true));
        } catch (error) {
          controller.abort(error);
          throw error;
        }
      }
    };
    const outcomes = await Promise.allSettled(Array.from({ length: Math.min(TREE_READ_CONCURRENCY, paths.length) }, read));
    const failure = outcomes.find(outcome => outcome.status === 'rejected');
    if (failure) throw controller.signal.reason ?? failure.reason;
    return entries;
  }
}

async function parallelReads(items, read) {
  let next = 0;
  let failure;
  await Promise.all(Array.from({ length: Math.min(TREE_READ_CONCURRENCY, items.length) }, async () => {
    while (!failure && next < items.length) {
      try {
        await read(items[next++]);
      } catch (error) {
        failure ??= error;
      }
    }
  }));
  if (failure) throw failure;
}

function findEntry(tree, name, checkCase) {
  if (!checkCase) return tree.find(entry => entry.path === name) ?? null;
  const matches = tree.filter(entry => typeof entry.path === 'string' && entry.path.toLowerCase() === name.toLowerCase());
  if (matches.length > 1 || (matches.length === 1 && matches[0].path !== name)) {
    throw new MemobotError('REMOTE_PATH_CONFLICT', 'Há uma colisão de maiúsculas e minúsculas no caminho remoto.');
  }
  return matches[0] ?? null;
}

function treeOid(entry) {
  if (entry?.type !== 'tree' || entry.mode !== '040000') {
    throw new MemobotError('UNSUPPORTED_REPOSITORY_OBJECT', 'O caminho intermediário deve ser um diretório Git comum.');
  }
  return checkedSha(entry.sha);
}

function checkedSha(value) {
  if (!sha.safeParse(value).success) invalidResponse();
  return value;
}

function matchesOperation(commit, parent, message) {
  return commit?.message?.replace(/[\r\n]+$/, '') === message &&
    commit.parents?.length === 1 && commit.parents[0].sha === parent;
}

function invalidResponse() {
  throw new MemobotError('INVALID_GITHUB_RESPONSE', 'A API retornou um objeto Git inconsistente.');
}

function requestFailure(message, signal) {
  const error = new MemobotError('GITHUB_UNAVAILABLE', message);
  if (signal.aborted && signal.reason?.name === 'TimeoutError') error.requestTimedOut = true;
  return error;
}

function readbackReason(error, signal) {
  if (signal.aborted) return 'DEADLINE_EXCEEDED';
  if (error?.requestTimedOut) return 'REQUEST_TIMEOUT';
  switch (error?.code) {
    case 'RATE_LIMIT': return 'RATE_LIMIT';
    case 'GITHUB_ACCESS':
    case 'UNSAFE_REPOSITORY': return 'REMOTE_ACCESS';
    case 'INCOMPLETE_TREE':
    case 'INVALID_REVISION':
    case 'INVALID_GITHUB_RESPONSE':
    case 'REMOTE_PATH_CONFLICT':
    case 'UNSUPPORTED_REPOSITORY_OBJECT': return 'INVALID_REMOTE_DATA';
    default: return 'REQUEST_FAILED';
  }
}

function writeUnknown(stage, reason) {
  const error = new MemobotError('WRITE_UNKNOWN', 'Não foi possível confirmar a gravação. Confira o commit e a árvore do branch em modo leitura.');
  error.stage = stage;
  error.reason = reason;
  throw error;
}
