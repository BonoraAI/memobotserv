import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const commit = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const repo = 'https://api.github.com/repos/BonoraAI/memobotserv';
const endpoints = {
  [repo + '/releases/latest']: { tag_name: 'v0.1.1', draft: false, prerelease: false,
    published_at: '2026-01-01T00:00:00Z',
    body: `<!-- memobotserv-pins:v1 commit=${commit} tree-sha256=${digest} -->` },
  [repo + '/git/ref/tags/v0.1.1']: { ref: 'refs/tags/v0.1.1', object: { type: 'commit', sha: commit } },
};

test('bare init prints a pinned command, without a keyring, scanner or authenticated request', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'memobot-discovery-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5 }));
  const preload = `import assert from 'node:assert/strict';
    const routes = ${JSON.stringify(endpoints)};
    globalThis.fetch = async (url, request) => {
      assert.ok(Object.hasOwn(routes, String(url)), 'Only public discovery endpoints are allowed');
      assert.equal(request.method ?? 'GET', 'GET');
      assert.equal(request.redirect, 'error');
      const headers = new Headers(request.headers);
      assert.equal(headers.has('authorization'), false);
      assert.equal(headers.has('cookie'), false);
      return Response.json(routes[url]);
    };`;
  function run(...args) {
    return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), cli, ...args], {
      cwd, windowsHide: true, encoding: 'utf8', timeout: 10_000,
      env: { SystemRoot: process.env.SystemRoot, PATH: cwd, GH_TOKEN: 'test-keyring-sentinel',
        MEMOBOT_SYNC_GITLEAKS: join(cwd, 'gitleaks-not-installed') },
    });
  }
  const installed = run('init');
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(installed.stderr, '');
  const recommendation = JSON.parse(installed.stdout);
  assert.equal(recommendation.status, 'installation_command');
  assert.equal(recommendation.source, 'github_release');
  assert.equal(recommendation.command,
    `npx --ignore-scripts github:BonoraAI/memobotserv#${commit} init --commit ${commit} --tree-sha256 ${digest}`);

  const preview = run('init', '--plan');
  assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).command, recommendation.command.replace(' init ', ' init --plan '));

  for (const options of [['--commit', commit], ['--tree-sha256', digest], ['--repo', 'ficticio']]) {
    const invalid = run('init', ...options);
    assert.equal(invalid.status, 1);
    assert.deepEqual(JSON.parse(invalid.stderr), { status: 'failed', code: 'INVALID_ARGUMENTS' });
  }
  const wrongDigest = run('init', '--plan', '--commit', commit, '--tree-sha256', digest);
  assert.equal(wrongDigest.status, 1);
  assert.deepEqual(JSON.parse(wrongDigest.stderr), { status: 'failed', code: 'RELEASE_INTEGRITY' });
});
