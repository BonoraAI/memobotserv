const repository = 'BonoraAI/memobotserv';
const api = 'https://api.github.com/repos/' + repository;
const fallback = Object.freeze({
  version: 'v0.1.0',
  commit: '52d498456fcc72305285fbf7a8eda95daa242011',
  treeSha256: 'e606f292c450c8ce3cc59044fd8bef42b00804514b7f43f75eca0337b6702f03',
});
const versionPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const markerPattern = /^<!-- memobotserv-pins:v1 commit=([a-f0-9]{40}) tree-sha256=([a-f0-9]{64}) -->\r?$/m;
const maxResponseBytes = 512 * 1024;
const invalid = Symbol('invalid_release_metadata');

async function readPublic(fetcher, endpoint, signal) {
  const response = await fetcher(api + endpoint, {
    method: 'GET', redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'memobotserv' },
  });
  if (!response.ok || response.redirected) throw new Error('Release metadata unavailable.');
  const reader = response.body?.getReader();
  if (!reader) throw invalid;
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxResponseBytes) {
        void reader.cancel().catch(() => {});
        throw invalid;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(json);
  } catch {
    throw invalid;
  }
}

function readPins(release) {
  const version = release?.tag_name;
  if (typeof version !== 'string' || version.length > 250 || version.trim() !== version || !versionPattern.test(version) ||
      release.draft !== false || release.prerelease !== false ||
      typeof release.published_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(release.published_at) ||
      !Number.isFinite(Date.parse(release.published_at)) || typeof release.body !== 'string') throw invalid;
  if (release.body.match(/<!--\s*memobotserv-pins\b/gi)?.length !== 1) throw invalid;
  const match = markerPattern.exec(release.body);
  if (!match) throw invalid;
  const [, commit, treeSha256] = match;
  if (version.startsWith('v0.0.') ||
      (version === fallback.version && (commit !== fallback.commit || treeSha256 !== fallback.treeSha256))) throw invalid;
  return { version, commit, treeSha256 };
}

async function checkedRelease(fetcher) {
  const signal = AbortSignal.timeout(8_000);
  const pins = readPins(await readPublic(fetcher, '/releases/latest', signal));
  const ref = await readPublic(fetcher, '/git/ref/tags/' + pins.version, signal);
  if (ref?.ref !== 'refs/tags/' + pins.version || typeof ref.object?.sha !== 'string' || ref.object.sha.length !== 40 ||
      !/^[a-f0-9]{40}$/.test(ref.object.sha)) throw invalid;
  let object = ref.object;
  if (object.type === 'tag') {
    const tag = await readPublic(fetcher, '/git/tags/' + object.sha, signal);
    if (tag?.sha !== object.sha || tag.tag !== pins.version) throw invalid;
    object = tag.object;
  }
  if (object?.type !== 'commit' || object.sha !== pins.commit) throw invalid;
  return pins;
}

export async function resolvePublicInstall({ fetcher = fetch, plan = false } = {}) {
  let pins;
  let source;
  let fallbackReason;
  try {
    pins = await checkedRelease(fetcher);
    source = 'github_release';
  } catch (error) {
    pins = fallback;
    source = 'bundled_fallback';
    fallbackReason = error === invalid ? 'invalid_release_metadata' : 'release_unavailable';
  }
  const command = 'npx --ignore-scripts github:' + repository + '#' + pins.commit +
    ' init' + (plan === true ? ' --plan' : '') + ' --commit ' + pins.commit + ' --tree-sha256 ' + pins.treeSha256;
  return { status: 'installation_command', ...pins, command, source, ...(fallbackReason ? { fallbackReason } : {}) };
}
