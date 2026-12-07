import assert from 'node:assert/strict';
import test from 'node:test';
import { GitHub } from '../src/github.js';
import { gitHubInstaller } from '../src/install-github.js';
import { readConfig } from '../src/model.js';

const config = {
  MEMOBOT_AGENT_ID: 'example', MEMOBOT_GITHUB_REPO: 'example/agent-docs', MEMOBOT_GITHUB_TOKEN: 'test-only',
};
const repo = { id: 123, private: true, visibility: 'private', full_name: 'Example/agent-docs',
  owner: { login: 'Example', id: 456 }, default_branch: 'main' };
const repositoryPath = '/repos/example/agent-docs';

test('configured repository ID is mandatory and must be a positive safe integer', async () => {
  for (const value of [undefined, '0', '-1', '1.0', '9007199254740992', '']) {
    assert.throws(() => readConfig({ ...config, MEMOBOT_GITHUB_REPO_ID: value }),
      { code: 'CONFIG_ERROR', message: /MEMOBOT_GITHUB_REPO_ID/ });
  }
  const github = new GitHub({ repository: config.MEMOBOT_GITHUB_REPO, branch: 'main' },
    () => assert.fail('No request without a configured ID'));
  await assert.rejects(github.ensurePrivate(), { code: 'CONFIG_ERROR' });
});

test('authority must confirm the configured name, ID, owner, privacy and default branch', async () => {
  const settings = readConfig({ ...config, MEMOBOT_GITHUB_REPO_ID: '123' });
  let metadata = repo;
  const github = new GitHub(settings, async (address, request) => {
    assert.equal(address, 'https://api.github.com' + repositoryPath);
    assert.equal(request.cache, 'no-store');
    return Response.json(metadata);
  });
  await github.ensurePrivate();
  for (const changed of [
    { id: 124 }, { id: undefined }, { id: '123' }, { full_name: 'example/new-name' },
    { owner: { login: 'other' } }, { owner: {} }, { owner: undefined },
    { private: false }, { private: undefined }, { visibility: 'internal' }, { visibility: undefined },
    { default_branch: 'other' }, { default_branch: undefined }, null,
  ]) {
    metadata = changed === null ? null : { ...repo, ...changed };
    await assert.rejects(github.ensurePrivate(), { code: 'UNSAFE_REPOSITORY' });
  }
});

test('bootstrap verifies the authenticated account immediately before creating a private repository', async () => {
  const github = gitHubInstaller('test-only', undefined, async (address, request) => {
    assert.equal(new URL(address).pathname, '/user');
    assert.equal(request.method, 'GET');
    return Response.json({ login: 'example', id: 457 });
  });
  await assert.rejects(github.createPrivate({ owner: 'example', ownerId: 456 }, 'agent-docs', 'example'),
    { code: 'ACCOUNT_MISMATCH' });
});

test('bootstrap rejects a repository whose readback ID differs from the creation response', async () => {
  const calls = [];
  const github = gitHubInstaller('test-only', undefined, async (address, request) => {
    const { pathname } = new URL(address);
    calls.push([request.method, pathname]);
    if (pathname === '/user') return Response.json({ login: 'example', id: 456 });
    if (pathname === '/user/repos') {
      assert.deepEqual(JSON.parse(request.body), { name: 'agent-docs', private: true, auto_init: true,
        description: 'Private memobotserv data (example)' });
      return Response.json({ id: 124 }, { status: 201 });
    }
    return Response.json({ ...repo, description: 'Private memobotserv data (example)' });
  });
  await assert.rejects(github.createPrivate({ owner: 'example', ownerId: 456 }, 'agent-docs', 'example'),
    { code: 'REPOSITORY_UNSAFE' });
  assert.deepEqual(calls, [['GET', '/user'], ['POST', '/user/repos'], ['GET', repositoryPath]]);
});
