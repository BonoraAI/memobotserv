import assert from 'node:assert/strict';
import test from 'node:test';
import { resolvePublicInstall } from '../src/release-discovery.js';

const origin = 'https://api.github.com/repos/BonoraAI/memobotserv';
const commit = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const tagSha = 'c'.repeat(40);
const version = 'v0.1.1';
const marker = `<!-- memobotserv-pins:v1 commit=${commit} tree-sha256=${digest} -->`;
const unrelated = 'https://example.invalid/ignored';
const latest = { tag_name: version, draft: false, prerelease: false, published_at: '2026-01-01T13:14:15Z',
  body: 'Release notes.\n' + marker, url: unrelated, assets_url: unrelated, target_commitish: 'ignored' };
const ref = { ref: 'refs/tags/' + version, object: { type: 'commit', sha: commit, url: unrelated }, url: unrelated };
const annotated = { sha: tagSha, tag: version, object: { type: 'commit', sha: commit, url: unrelated } };
const baselineCommit = '52d498456fcc72305285fbf7a8eda95daa242011';
const baselineDigest = 'e606f292c450c8ce3cc59044fd8bef42b00804514b7f43f75eca0337b6702f03';

function mock(responses) {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, options });
    const value = responses[calls.length - 1];
    if (value instanceof Error) throw value;
    return value instanceof Response ? value : Response.json(value);
  };
  return { fetcher, calls };
}

test('a public stable release returns a pinned command without using a payload URL or authentication', async () => {
  const { fetcher, calls } = mock([latest, ref]);
  const result = await resolvePublicInstall({ fetcher, plan: true });
  assert.deepEqual(result, { status: 'installation_command', version, commit, treeSha256: digest, source: 'github_release',
    command: `npx --ignore-scripts github:BonoraAI/memobotserv#${commit} init --plan --commit ${commit} --tree-sha256 ${digest}` });
  assert.deepEqual(calls.map(call => call.url), [origin + '/releases/latest', origin + '/git/ref/tags/' + version]);
  for (const { options } of calls) {
    assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(new Headers(options.headers).has('authorization'), false);
    assert.equal(new Headers(options.headers).has('cookie'), false);
  }
  assert.equal(calls[0].options.signal, calls[1].options.signal);
});

test('an annotated tag resolves through its exact Git object', async () => {
  const tagRef = { ...ref, object: { type: 'tag', sha: tagSha, url: unrelated } };
  const { fetcher, calls } = mock([latest, tagRef, annotated]);
  const result = await resolvePublicInstall({ fetcher });
  assert.equal(calls[2].url, origin + '/git/tags/' + tagSha);
  assert.equal(result.source, 'github_release');
  assert.ok(!result.command.includes('--plan'));
  for (const tag of [{ ...annotated, tag: 'v2.0.0' }, { ...annotated, sha: commit },
    { ...annotated, object: { type: 'tree', sha: commit } }]) {
    const bad = await resolvePublicInstall({ fetcher: mock([latest, tagRef, tag]).fetcher });
    assert.equal(bad.fallbackReason, 'invalid_release_metadata');
  }
});

test('unpublished or ambiguous notes and invalid identifiers fall back before another request', async () => {
  for (const patch of [{ draft: true }, { prerelease: true }, { published_at: null }, { published_at: 'invalid' },
    { tag_name: 'v1.0.1-rc.1' }, { tag_name: 'v01.0.0' }, { tag_name: 'v1.0.0/../../other' }, { tag_name: 'v0.0.9' },
    { tag_name: 'v0.1.1\n' },
    { body: null }, { body: 'missing' }, { body: marker + '\n' + marker }, { body: marker + '\n<!-- memobotserv-pins:v2' },
    { body: 'Embedded ' + marker }, { body: marker.replace(commit, 'not-a-commit') },
    { body: marker.replace(digest, 'not-a-digest') }, { body: 'x'.repeat(512 * 1024) + '\n' + marker }, { tag_name: 'v0.1.0' }]) {
    const { fetcher, calls } = mock([{ ...latest, ...patch }]);
    const result = await resolvePublicInstall({ fetcher });
    assert.equal(calls.length, 1);
    assert.equal(result.commit, baselineCommit);
    assert.equal(result.treeSha256, baselineDigest);
    assert.equal(result.fallbackReason, 'invalid_release_metadata');
  }
});

test('tag mismatch and unavailable or malformed public responses return only the bundled pins', async () => {
  for (const [responses, reason] of [
    [[latest, { ...ref, ref: 'refs/heads/main' }], 'invalid_release_metadata'],
    [[latest, { ...ref, object: { type: 'commit', sha: tagSha } }], 'invalid_release_metadata'],
    [[latest, { ...ref, object: { type: 'tag', sha: '../../elsewhere' } }], 'invalid_release_metadata'],
    [[new Response('{', { status: 200 })], 'invalid_release_metadata'],
    [[new Response(null, { status: 404 })], 'release_unavailable'],
    [[latest, new Error('network issue: do not print')], 'release_unavailable'],
  ]) {
    const { fetcher } = mock(responses);
    const result = await resolvePublicInstall({ fetcher });
    assert.deepEqual(result, { status: 'installation_command', version: 'v0.1.0', commit: baselineCommit,
      treeSha256: baselineDigest, source: 'bundled_fallback', fallbackReason: reason,
      command: `npx --ignore-scripts github:BonoraAI/memobotserv#${baselineCommit} init --commit ${baselineCommit} --tree-sha256 ${baselineDigest}` });
  }
});
