import assert from 'node:assert/strict';
import test from 'node:test';
import { GitHub } from '../src/github.js';
import { readConfig } from '../src/model.js';

test('a configured repository ID must match the private repository returned by GitHub', async () => {
  const config = {
    MEMOBOT_AGENT_ID: 'example', MEMOBOT_GITHUB_REPO: 'example/agent-docs',
    MEMOBOT_GITHUB_TOKEN: 'test-only', MEMOBOT_GITHUB_REPO_ID: '123',
  };
  const settings = readConfig(config);
  let id = 123;
  const github = new GitHub(settings, async address => {
    assert.equal(address, 'https://api.github.com/repos/example/agent-docs');
    return Response.json({ private: true, visibility: 'private', full_name: 'example/agent-docs', id });
  });
  await github.ensurePrivate();
  for (id of [124, undefined, '123']) {
    await assert.rejects(github.ensurePrivate(), { code: 'UNSAFE_REPOSITORY' });
  }
  for (const value of ['0', '-1', '1.0', '9007199254740992', '']) {
    assert.throws(() => readConfig({ ...config, MEMOBOT_GITHUB_REPO_ID: value }), { code: 'CONFIG_ERROR' });
  }
});
