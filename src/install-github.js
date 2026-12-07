import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { GitHub } from './github.js';
import { MemobotError, pathFor, validateContent } from './model.js';

const exec = promisify(execFile);
const apiRoot = 'https://api.github.com';
const configText = JSON.stringify({ schemaVersion: 2, defaults: {}, agentLayout: 'name-slug' }, null, 2) + '\n';
export const ownerPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
export const repoPattern = /^[a-z\d][a-z\d_.-]{0,99}$/i;
const ignoredGhEnv = /^(?:GH_(?:TOKEN|ENTERPRISE_TOKEN|HOST|REPO|DEBUG|FORCE_TTY)|GITHUB_(?:TOKEN|ENTERPRISE_TOKEN)|MEMOBOT_GITHUB_TOKEN)$/i;

export async function ghCredential({ command = exec, executable = findGitHubCli } = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !ignoredGhEnv.test(key)));
  env.GH_PROMPT_DISABLED = '1';
  const opts = { env, windowsHide: true, timeout: 20_000, maxBuffer: 256 * 1024 };
  try {
    const program = await executable(env);
    if (!isAbsolute(program)) throw new Error();
    const status = await command(program, ['auth', 'status', '--hostname', 'github.com', '--active', '--json', 'hosts'], opts);
    const accounts = JSON.parse(status.stdout)?.hosts?.['github.com'];
    const entry = Array.isArray(accounts) && accounts.length === 1 ? accounts[0] : null;
    if (!entry || entry.state !== 'success' || entry.active !== true || entry.tokenSource !== 'keyring' ||
        !ownerPattern.test(entry.login ?? '')) throw new Error();
    const result = await command(program, ['auth', 'token', '--hostname', 'github.com', '--user', entry.login], opts);
    const token = result.stdout.trim();
    if (!/^[\x21-\x7e]{16,4096}$/.test(token)) throw new Error();
    return { login: entry.login, token };
  } catch {
    throw error('GH_KEYRING_REQUIRED', 'Authenticate GitHub CLI using the operating system keyring.');
  }
}

async function findGitHubCli(env) {
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  const name = process.platform === 'win32' ? 'gh.exe' : 'gh';
  for (const folder of path.split(delimiter).filter(isAbsolute)) {
    const file = await realpath(join(folder, name)).catch(() => null);
    if (file && (await lstat(file)).isFile()) return file;
  }
  throw new Error();
}

export function gitHubInstaller(token, scan, fetchImpl = fetch) {
  const request = async (path, body, allowMissing = false) => {
    const response = await fetchImpl(apiRoot + path, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'memobotserv' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => { throw error('GITHUB_UNAVAILABLE', 'GitHub did not return a response.'); });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw error('GITHUB_REJECTED', 'GitHub rejected the installation request.');
    try {
      return await response.json();
    } catch {
      throw error('GITHUB_UNAVAILABLE', 'GitHub did not return a usable response.');
    }
  };
  const repository = (owner, repo) => request('/repos/' + owner + '/' + repo, undefined, true);
  const account = async expectedLogin => {
    const identity = await request('/user');
    if (typeof identity?.login !== 'string' || !ownerPattern.test(identity.login) ||
        identity.login.toLowerCase() !== expectedLogin.toLowerCase() ||
        !Number.isSafeInteger(identity.id) || identity.id <= 0) {
      throw error('ACCOUNT_MISMATCH', 'The authenticated GitHub account does not match this installation.');
    }
    return { owner: identity.login.toLowerCase(), ownerId: identity.id };
  };
  return {
    account,
    repository,
    async createPrivate(expectedAccount, repo, installationId) {
      const marker = bootstrapMarker(installationId);
      const verifiedAccount = await account(expectedAccount.owner);
      if (verifiedAccount.ownerId !== expectedAccount.ownerId) {
        throw error('ACCOUNT_MISMATCH', 'The authenticated GitHub account changed before repository creation.');
      }
      let created;
      try {
        created = await request('/user/repos', { name: repo, private: true, auto_init: true, description: marker });
      } catch (cause) {
        const current = await repository(expectedAccount.owner, repo).catch(() => null);
        if (current?.description !== marker) throw cause;
        checkPrivateRepository(current, expectedAccount, repo);
        return current;
      }
      const current = await repository(expectedAccount.owner, repo);
      if (!current || current.description !== marker || !Number.isSafeInteger(created?.id) || created.id <= 0) {
        throw error('CREATE_UNCONFIRMED', 'The created repository could not be confirmed.');
      }
      checkPrivateRepository(current, expectedAccount, repo, created.id);
      return current;
    },
    async initialize(opts) {
      const settings = { repository: opts.owner + '/' + opts.repo, repositoryId: opts.repoId,
        branch: opts.branch, token };
      const github = new GitHub(settings, fetchImpl, scan);
      const signal = AbortSignal.timeout(45_000);
      await github.ensurePrivate(signal);
      const head = await github.head(signal);
      const snapshot = await github.snapshot(head, signal);
      const root = await snapshot.tree(snapshot.root);
      if (root.some(item => !validRoot(item))) {
        throw error('REPOSITORY_UNRELATED', 'The repository contains files outside the memobotserv layout.');
      }
      const doc = pathFor('example', 'config');
      const existing = await snapshot.entry(doc.path, true);
      if (existing) {
        const content = validateContent(doc, await github.readBlob(existing, signal), 'example');
        if (JSON.parse(content).agentLayout !== 'name-slug') {
          throw error('REPOSITORY_UNRELATED', 'The existing repository uses a different layout.');
        }
        return { head, schemaCreated: false };
      }
      if (!opts.owned || root.some(item => item.path !== 'README.md')) {
        throw error('REPOSITORY_UNRELATED', 'The existing repository does not have a compatible memobotserv schema.');
      }
      await scan([{ path: doc.path, content: configText }]);
      const initialized = await github.commit(head, [{ path: doc.path, content: configText }],
        'initialize ' + opts.installationId, signal);
      return { head: initialized, schemaCreated: true };
    },
  };
}

export function bootstrapMarker(id) {
  return 'Private memobotserv data (' + id + ')';
}

export function checkPrivateRepository(remote, account, repo, priorId) {
  if (typeof remote?.full_name !== 'string' || remote.full_name.toLowerCase() !== account.owner + '/' + repo.toLowerCase() ||
      remote.private !== true || remote.visibility !== 'private' || remote.owner?.id !== account.ownerId ||
      typeof remote.owner.login !== 'string' || remote.owner.login.toLowerCase() !== account.owner || !Number.isSafeInteger(remote.id) ||
      remote.id <= 0 || (priorId != null && priorId !== remote.id) ||
      !/^[a-z\d][a-z\d_-]{0,99}$/i.test(remote.default_branch ?? '')) {
    throw error('REPOSITORY_UNSAFE', 'A private repository owned by the authenticated account is required.');
  }
  return { repoId: remote.id, branch: remote.default_branch };
}

function validRoot(item) {
  if (item.path === 'agents') return item.type === 'tree' && item.mode === '040000';
  return ['README.md', 'memobot.json'].includes(item.path) && item.type === 'blob' && item.mode === '100644';
}

function error(code, message) {
  return new MemobotError(code, message);
}
