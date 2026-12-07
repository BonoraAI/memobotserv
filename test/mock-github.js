import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gitBlobSha } from '../src/model.js';

const owner = 'ficticio/memobotserv';
const api = '/repos/' + owner;
const hash = value => createHash('sha1').update(value).digest('hex');

export const settings = {
  repository: owner,
  repositoryId: 456,
  branch: 'main',
  agentId: 'exemplo',
  role: 'agent',
  token: 'dummy-for-tests',
};

const example = 'agents/exemplo/';
const examplePaths = [
  'memobot.json',
  example + 'profile.json',
  example + 'instructions.md',
  example + 'memories/preferencia.md',
  example + 'learnings/revisao.md',
  example + 'skills/revisar-relatorios/SKILL.md',
  example + 'skills/revisar-relatorios/referencias/lista.md',
];

export class FakeGitHub {
  commits = new Map();
  trees = new Map();
  blobs = new Map();
  mutationCalls = 0;
  loseNextResponse = false;
  nextResponse = null;
  private = true;

  constructor() {
    const files = Object.fromEntries(examplePaths.map(path => [path,
      readFileSync(new URL('./fixtures/repository/' + path, import.meta.url), 'utf8')]));
    files['agents/outro/memories/privado.md'] = 'Outro agente fictício';
    files['.github/fora.md'] = 'Arquivo fictício fora do escopo';
    this.initial = this.addCommit(files, null, 'estado inicial fictício');
    this.head = this.initial;
  }

  addCommit(files, parent, message, modeOverrides = {}) {
    const tree = this.buildTree(files, modeOverrides);
    const sha = hash(JSON.stringify({ tree, parent, message }));
    this.commits.set(sha, {
      sha, tree: { sha: tree }, parents: parent ? [{ sha: parent }] : [],
      message, files, modeOverrides,
    });
    return sha;
  }

  buildTree(files, modeOverrides, prefix = '') {
    const children = new Map();
    for (const [path, content] of Object.entries(files)) {
      if (!path.startsWith(prefix)) continue;
      const [name, ...rest] = path.slice(prefix.length).split('/');
      if (rest.length) {
        children.set(name, null);
      } else {
        const sha = gitBlobSha(content);
        const size = Buffer.byteLength(content);
        const mode = modeOverrides[path] ?? '100644';
        this.blobs.set(sha, { sha, size, encoding: 'base64', content: Buffer.from(content).toString('base64') });
        children.set(name, { path: name, sha, size, mode, type: mode === '160000' ? 'commit' : 'blob' });
      }
    }
    const entries = [...children].sort(([a], [b]) => a < b ? -1 : Number(a > b)).map(([name, file]) => file ?? {
      path: name, type: 'tree', mode: '040000', sha: this.buildTree(files, modeOverrides, prefix + name + '/'),
    });
    const sha = hash(JSON.stringify(entries));
    this.trees.set(sha, entries);
    return sha;
  }

  recursiveTree(sha, prefix = '') {
    return this.trees.get(sha).flatMap(entry => {
      const path = prefix + entry.path;
      const item = { ...entry, path };
      return entry.type === 'tree' ? [item, ...this.recursiveTree(entry.sha, path + '/')] : [item];
    });
  }

  addExternalChanges(changes, modeOverrides) {
    const files = { ...this.commits.get(this.head).files, ...changes };
    this.head = this.addCommit(files, this.head, 'alteração externa fictícia', modeOverrides);
    return this.head;
  }

  fetch = async (url, options) => {
    const { pathname, searchParams, origin } = new URL(url);
    assert.equal(origin, 'https://api.github.com');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + settings.token);
    if (this.nextResponse !== null) {
      const response = this.nextResponse;
      this.nextResponse = null;
      return Response.json(response.body, { status: response.status, headers: response.headers });
    }
    if (pathname === '/graphql') {
      return this.commit(JSON.parse(options.body));
    }
    if (pathname === api) {
      return Response.json({ full_name: owner, id: settings.repositoryId, owner: { login: 'ficticio' },
        default_branch: settings.branch, private: this.private, visibility: this.private ? 'private' : 'public' });
    }
    if (pathname === api + '/git/ref/heads/main') {
      return Response.json({ ref: 'refs/heads/main', object: { type: 'commit', sha: this.head } });
    }
    const comparison = api + '/compare/';
    if (pathname.startsWith(comparison)) {
      const [base, target] = pathname.slice(comparison.length).split('...');
      let probe = target;
      while (probe && probe !== base) probe = this.commits.get(probe)?.parents[0]?.sha;
      return Response.json(probe ? { status: 'ahead', merge_base_commit: { sha: base } } : { status: 'diverged' });
    }
    const [section, type, sha] = pathname.slice(api.length + 1).split('/');
    assert.equal(section, 'git');
    if (type === 'trees' && this.trees.has(sha)) {
      const tree = searchParams.has('recursive') ? this.recursiveTree(sha) : this.trees.get(sha);
      return Response.json({ sha, tree, truncated: false });
    }
    if (type === 'commits' && this.commits.has(sha)) {
      const { tree, parents, message } = this.commits.get(sha);
      return Response.json({ sha, tree, parents, message });
    }
    if (type === 'blobs' && this.blobs.has(sha)) {
      return Response.json(this.blobs.get(sha));
    }
    return Response.json({ message: 'fictício: não encontrado' }, { status: 404 });
  };

  commit({ variables: { input } }) {
    this.mutationCalls += 1;
    assert.deepEqual(input.branch, { repositoryNameWithOwner: owner, branchName: 'main' });
    if (this.head !== input.expectedHeadOid) {
      return Response.json({ data: { createCommitOnBranch: null }, errors: [{
        type: 'STALE_DATA', message: 'Expected branch to point to the previous SHA',
      }] });
    }
    const prior = this.commits.get(this.head);
    const files = { ...prior.files };
    for (const { path } of input.fileChanges.deletions) {
      assert.ok(Object.hasOwn(files, path));
      delete files[path];
    }
    for (const { path, contents } of input.fileChanges.additions) {
      files[path] = Buffer.from(contents, 'base64').toString('utf8');
    }
    const { headline, body } = input.message;
    this.head = this.addCommit(files, this.head, body ? `${headline}\n\n${body}` : headline, prior.modeOverrides);
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw new Error('Resposta fictícia perdida depois do commit');
    }
    return Response.json({ data: { createCommitOnBranch: { commit: { oid: this.head } } } });
  }
}
