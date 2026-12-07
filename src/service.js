import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MemobotError, assertSafeBlob, assertBlobSize, gitBlobSha, hasPortableFrontMatter, identify, kinds,
  parsePortableRecord, pathFor, sha, validateContent } from './model.js';
import { layoutConflict, profileFitsFolder, readAgentLayout } from './remote-layout.js';

const singleton = new Set(['config', 'profile', 'instructions']);
const groups = { memory: 'memories', learning: 'learnings', skill: 'skills', skill_file: 'skills' };
const agentKinds = ['profile', 'instructions', 'memory', 'learning', 'skill', 'skill_file'];
const pageSize = 50;
const maxRestoreChanges = 100;
const maxRestoreBytes = 6 * 1024 * 1024;
const cursorSchema = z.strictObject({
  head: sha,
  kind: kinds,
  after: z.string().min(1).max(400),
  scope: z.string().max(320),
});

export class Memobot {
  constructor(settings, github) {
    this.settings = settings;
    this.github = github;
    this.configuration = new WeakMap();
  }

  async open(revision, signal) {
    await this.github.ensurePrivate(signal);
    const currentHead = await this.github.head(signal);
    if (revision !== undefined) await this.github.requireAncestor(revision, currentHead, signal);
    return this.github.snapshot(revision ?? currentHead, signal);
  }

  async folderFor(snapshot, kind, signal) {
    const { agentId } = this.settings;
    const config = await this.repositoryConfig(snapshot, signal);
    if (kind === 'config') return agentId;
    const layout = await readAgentLayout(snapshot, this.github, signal);
    if (layout.has(agentId)) {
      const folder = layout.get(agentId);
      if (folder !== agentId && await snapshot.entry('agents/' + agentId, true)) throw layoutConflict();
      return folder;
    }
    if ([...layout.values()].includes(agentId)) throw layoutConflict();
    await snapshot.entry('agents/' + agentId, true);
    return config?.agentLayout === 'name-slug' ? null : agentId;
  }

  async repositoryConfig(snapshot, signal) {
    if (this.configuration.has(snapshot)) return this.configuration.get(snapshot);
    const config = pathFor(this.settings.agentId, 'config');
    const entry = await snapshot.entry(config.path);
    const value = entry === null ? null : JSON.parse(await this.read(config, entry, signal));
    this.configuration.set(snapshot, value);
    return value;
  }

  async list({ kind, revision, cursor }, signal) {
    const scope = this.settings.repository.toLowerCase() + ':' + this.settings.branch + ':' + this.settings.agentId;
    const start = cursor ? decodeCursor(cursor, scope, kind, revision) : undefined;
    const snapshot = await this.open(start?.head ?? revision, signal);
    const folder = await this.folderFor(snapshot, kind, signal);
    const entries = folder === null ? [] : await this.entries(snapshot, kind, folder);
    const sorted = entries.sort((left, right) => left.path < right.path ? -1 : Number(left.path > right.path));
    const offset = start ? sorted.findIndex(item => item.path === start.after) + 1 : 0;
    if (start && offset === 0) throw invalidCursor();
    const page = sorted.slice(offset, offset + pageSize);
    const nextCursor = offset + page.length < sorted.length
      ? Buffer.from(JSON.stringify({ head: snapshot.revision, kind, after: page.at(-1).path, scope })).toString('base64url')
      : null;
    return { head: snapshot.revision, kind, items: page.map(publicEntry), nextCursor };
  }

  async get({ kind, id, revision }, signal) {
    const doc = pathFor(this.settings.agentId, kind, id);
    const snapshot = await this.open(revision, signal);
    const folder = await this.folderFor(snapshot, kind, signal);
    const entry = folder === null ? null : await snapshot.entry(pathFor(folder, kind, id).path);
    if (!entry) throw new MemobotError('NOT_FOUND', 'Documento não encontrado na revisão consultada.');
    if (kind === 'skill_file') await this.requireSkill(snapshot, folder, id);
    const content = await this.read(doc, entry, signal);
    return { head: snapshot.revision, ...publicEntry({ ...doc, entry }), content };
  }

  async put({ kind, id, content, expectedRevision }, signal) {
    const { agentId, role } = this.settings;
    if (role !== 'admin' && !(role === 'agent' && ['memory', 'learning'].includes(kind))) {
      throw new MemobotError('FORBIDDEN', 'O papel configurado não permite gravar esse tipo de documento.');
    }
    const doc = pathFor(agentId, kind, id);
    validateContent(doc, content, agentId);
    const revision = gitBlobSha(content);
    const operationId = randomUUID();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const snapshot = await this.open(undefined, signal);
      const folder = await this.folderFor(snapshot, kind, signal);
      if (folder === null) throw new MemobotError('NOT_FOUND', 'Inicialize o perfil do agente seguindo o PROTOCOL.md ou pela sincronização antes de gravar.');
      const { path } = pathFor(folder, kind, id);
      if (kind === 'skill_file') await this.requireSkill(snapshot, folder, id);
      const current = await snapshot.entry(path);
      const previous = current === null ? null : assertSafeBlob(current).sha;
      if (expectedRevision !== previous) {
        throw new MemobotError('REVISION_CONFLICT', 'O documento mudou. Consulte a revisão atual antes de gravar.');
      }
      if (previous === revision) return { head: snapshot.revision, kind, id, revision, changed: false };
      const config = await this.repositoryConfig(snapshot, signal);
      if (config?.schemaVersion === 2 && (kind === 'memory' || kind === 'learning')) {
        const record = parsePortableRecord(doc, content);
        if (current !== null) {
          const prior = await this.read(doc, current, signal);
          const created = portableCreationTime(doc, prior);
          if (created !== undefined && created !== record.created) {
            throw new MemobotError('INVALID_CONTENT', 'A data de criação do registro deve ser preservada.');
          }
        }
      }
      if (kind === 'config') assertSameLayout(config, content);
      if (kind === 'profile') {
        const proposed = JSON.parse(content);
        const prior = current && JSON.parse(await this.read(doc, current, signal));
        if (proposed.schemaVersion !== (prior?.schemaVersion ?? config?.schemaVersion ?? 1)) {
          throw new MemobotError('LAYOUT_CHANGE_REQUIRED', 'Altere a versão do perfil pela sincronização.');
        }
        if (!profileFitsFolder(folder, proposed)) throw layoutConflict();
        if (prior && config?.agentLayout === 'name-slug' && proposed.name !== prior.name) {
          throw new MemobotError('LAYOUT_CHANGE_REQUIRED', 'Altere o nome do agente pela sincronização do OpenBot.');
        }
      }
      try {
        const head = await this.github.commit(snapshot.revision, [{ path, content }], operationId, signal);
        return { head, kind, id, revision, changed: true };
      } catch (error) {
        if (error.code !== 'HEAD_CONFLICT' || attempt === 1) throw error;
      }
    }
  }

  async restore({ sourceRevision, expectedHead, scope = 'agent', apply = false }, signal) {
    if (this.settings.role !== 'admin') {
      throw new MemobotError('FORBIDDEN', 'A restauração exige uma instância administrativa.');
    }
    const current = await this.open(undefined, signal);
    if (current.revision !== expectedHead) {
      throw new MemobotError('HEAD_CONFLICT', 'O branch mudou. Consulte o estado atual e refaça a prévia.');
    }
    await this.github.requireAncestor(sourceRevision, expectedHead, signal);
    const source = sourceRevision === expectedHead ? current : await this.github.snapshot(sourceRevision, signal);
    const anchor = scope === 'config' ? 'config' : 'profile';
    const folder = await this.folderFor(current, anchor, signal);
    const sourceFolder = source === current ? folder : await this.folderFor(source, anchor, signal);
    if (folder === null || sourceFolder === null) {
      throw new MemobotError('INVALID_SNAPSHOT', 'A restauração exige uma pasta identificada para o agente na origem e no destino.');
    }
    const sourceFiles = await this.manifest(source, scope, sourceFolder, folder);
    if (!sourceFiles.has(pathFor(folder, anchor).path)) {
      throw new MemobotError('INVALID_SNAPSHOT', 'A revisão de origem precisa conter o documento principal do escopo.');
    }
    const currentFiles = source === current ? sourceFiles : await this.manifest(current, scope, folder, folder);
    const paths = [...new Set([...sourceFiles.keys(), ...currentFiles.keys()])].sort();
    const deltas = paths.filter(path => sourceFiles.get(path)?.entry.sha !== currentFiles.get(path)?.entry.sha);
    if (deltas.length > maxRestoreChanges) {
      throw new MemobotError('RESTORE_TOO_LARGE', 'A restauração excede o limite de 100 arquivos alterados.');
    }

    // Valida todo o snapshot de origem, inclusive arquivos iguais aos atuais.
    let totalBytes = 0;
    const changes = [];
    const plan = [];
    for (const [path, doc] of sourceFiles) {
      assertBlobSize(doc.entry);
      totalBytes += doc.entry.size;
      if (totalBytes > maxRestoreBytes) {
        throw new MemobotError('RESTORE_TOO_LARGE', 'O snapshot de restauração excede 6 MiB de texto.');
      }
      const content = await this.read(doc, doc.entry, signal);
      if (doc.entry.sha === currentFiles.get(path)?.entry.sha) continue;
      if (doc.kind === 'profile' && !profileFitsFolder(folder, JSON.parse(content))) {
        throw new MemobotError('INVALID_SNAPSHOT', 'O perfil de origem é incompatível com a pasta atual do agente.');
      }
      if (scope === 'config') assertSameLayout(await this.repositoryConfig(current, signal), content);
      changes.push({ path, content });
    }
    for (const path of deltas) {
      const previous = currentFiles.get(path);
      const selected = sourceFiles.get(path);
      if (!selected) changes.push({ path, content: null });
      plan.push({
        ...publicEntry(selected ?? previous),
        from: previous?.entry.sha ?? null,
        to: selected?.entry.sha ?? null,
        action: !previous ? 'add' : (!selected ? 'delete' : 'update'),
      });
    }
    const result = { sourceRevision, expectedHead, head: expectedHead, scope, applied: false, plan };
    if (apply && changes.length > 0) {
      result.head = await this.github.commit(expectedHead, changes, randomUUID(), signal);
      result.applied = true;
    }
    return result;
  }

  async read(doc, entry, signal) {
    const content = await this.github.readBlob(entry, signal);
    return validateContent(doc, content, this.settings.agentId);
  }

  async requireSkill(snapshot, folder, fileId) {
    const doc = pathFor(folder, 'skill', fileId.split('/')[0]);
    const entry = await snapshot.entry(doc.path);
    if (!entry) throw new MemobotError('SKILL_NOT_FOUND', 'Crie o SKILL.md antes dos arquivos de suporte.');
    assertSafeBlob(entry);
  }

  async manifest(snapshot, scope, folder, targetFolder) {
    const items = await Promise.all((scope === 'config' ? ['config'] : agentKinds)
      .map(kind => this.entries(snapshot, kind, folder)));
    return new Map(items.flat().map(doc => [pathFor(targetFolder, doc.kind, doc.id).path, doc]));
  }

  async entries(snapshot, kind, folder) {
    if (singleton.has(kind)) {
      const doc = pathFor(folder, kind);
      const entry = await snapshot.entry(doc.path);
      return entry ? [{ ...doc, entry: assertSafeBlob(entry) }] : [];
    }
    const group = 'agents/' + folder + '/' + groups[kind];
    const entries = await snapshot.filesUnder(group);
    const results = [];
    const skills = kind === 'skill_file'
      ? new Set(entries.flatMap(entry => {
        const doc = identify(folder, 'skill', entry.path);
        if (!doc) return [];
        assertSafeBlob(entry);
        return [doc.id];
      }))
      : null;
    for (const entry of entries) {
      if (entry.type === 'tree' && entry.mode === '040000') continue;
      const doc = identify(folder, kind, entry.path);
      if (!doc) continue;
      if (skills && !skills.has(doc.id.split('/')[0])) {
        throw new MemobotError('SKILL_NOT_FOUND', 'Há um arquivo de suporte sem SKILL.md na revisão.');
      }
      results.push({ ...doc, entry: assertSafeBlob(entry) });
    }
    return results;
  }
}

function publicEntry({ kind, id, entry }) {
  return id === undefined ? { kind, revision: entry.sha } : { kind, id, revision: entry.sha };
}

function portableCreationTime(doc, content) {
  if (!hasPortableFrontMatter(content)) return undefined;
  try {
    return parsePortableRecord(doc, content).created;
  } catch (error) {
    // A legacy Markdown header can contain these keys without using the portable format.
    if (error.code !== 'INVALID_CONTENT') throw error;
  }
}

function assertSameLayout(current, content) {
  const proposed = JSON.parse(content);
  if (proposed.schemaVersion !== (current?.schemaVersion ?? 1) || proposed.agentLayout !== current?.agentLayout) {
    throw new MemobotError('LAYOUT_CHANGE_REQUIRED', 'Altere o formato das pastas pela sincronização do OpenBot.');
  }
}

function decodeCursor(cursor, scope, kind, revision) {
  try {
    const decoded = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    if (kind === decoded.kind && scope === decoded.scope && (!revision || decoded.head === revision)) return decoded;
  } catch {
    throw invalidCursor();
  }
  throw invalidCursor();
}

function invalidCursor() {
  return new MemobotError('INVALID_CURSOR', 'Cursor incompatível com o escopo ou a revisão.');
}
