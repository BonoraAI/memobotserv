import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import yauzl from 'yauzl';
import { MemobotError, pathFor, validateContent } from './model.js';

export const documentLimit = 128 * 1024;
const bundleLimit = 8 * 1024 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const supportExtension = /\.(?:md|markdown|txt|json|ya?ml|toml|ini|cfg|csv|tsv|xml|svg|html|css|jsx?|mjs|cjs|tsx?|php|py|sh|bash|ps1|sql|jsonl)$/;
const excludedPath = /(?:^|\/)(?:\.[^/]+|node_modules|__pycache__|vault|browser[-_]?profiles?|history|dumps?|logs?)(?:\/|$)|(?:^|[\/_.-])(?:credentials?|secrets?|cookies?|passwords?|tokens?|id_rsa|id_ed25519)(?:[\/_.-]|$)|\.(?:env|pem|key|pfx|p12|kdbx|log|sqlite3?|db|bak|zip|tar|gz|7z)$/i;
const windowsReserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function decodeText(bytes) {
  try {
    return decoder.decode(bytes);
  } catch {
    throw new MemobotError('INVALID_CONTENT', 'A origem deve conter texto UTF-8.');
  }
}

export async function readSource(root, parts, limit) {
  const directory = resolve(root);
  try {
    if (await realpath(directory) !== directory) unsafeSource();
    let path = directory;
    for (const part of parts.slice(0, -1)) {
      if (!safeSegment(part)) unsafeSource();
      path = join(path, part);
      if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) unsafeSource();
    }
    const name = parts.at(-1);
    if (!safeSegment(name)) unsafeSource();
    path = join(path, name);
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || await realpath(path) !== path) unsafeSource();
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await file.stat({ bigint: true });
      if (!sameFile(before, opened) || await realpath(path) !== path) unsafeSource();
      if (opened.size > BigInt(limit)) {
        throw new MemobotError('SOURCE_TOO_LARGE', 'Um arquivo da origem excede o limite de leitura.');
      }
      const content = Buffer.alloc(Number(opened.size) + 1);
      let offset = 0;
      while (offset < content.length) {
        const { bytesRead } = await file.read(content, offset, content.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      const current = await lstat(path, { bigint: true });
      if (BigInt(offset) !== opened.size || !sameFile(opened, current) ||
          !sameFile(opened, await file.stat({ bigint: true })) || await realpath(path) !== path) unsafeSource();
      return content.subarray(0, offset);
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof MemobotError) throw error;
    unsafeSource();
  }
}

function sameFile(a, b) {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function safeSegment(part) {
  return /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(part) && !part.endsWith('.') && !windowsReserved.test(part);
}

function unsafeSource() {
  throw new MemobotError('UNSAFE_SOURCE', 'Um caminho local é irregular, contém um link ou mudou durante a leitura.');
}

export async function readSkill(root, manifest, { skillId, slug, version }, agentId) {
  if (!manifest) return null;
  const bytes = await readSource(root, [skillId, String(version), 'bundle.zip'], bundleLimit);
  if (!bytes) return null;
  try {
    if (createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) invalidBundle();
    const zip = await yauzl.fromBufferPromise(bytes, { strictFileNames: true, validateEntrySizes: true });
    if (zip.entryCount > 512) invalidBundle();
    const expected = new Set(manifest.files);
    const expectedLower = new Set(manifest.files.map(path => path.toLowerCase()));
    if (expected.size !== manifest.files.length || !expected.has('SKILL.md')) invalidBundle();
    const seen = new Set();
    const docs = [];
    let total = 0;
    for await (const entry of zip.eachEntry()) {
      const directory = entry.fileName.endsWith('/');
      const relative = directory ? entry.fileName.slice(0, -1) : entry.fileName;
      const segments = relative.split('/');
      if (excludedPath.test(relative)) {
        throw new MemobotError('SENSITIVE_CONTENT', 'Um pacote de skill contém um caminho excluído pela política de dados.');
      }
      const key = relative.toLowerCase();
      const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
      const dosReparse = entry.externalFileAttributes & 0x400;
      if (segments.length > 4 || segments.some(part => !safeSegment(part)) || seen.has(key) || dosReparse ||
          (unixType && unixType !== (directory ? 0o040000 : 0o100000)) ||
          (!directory && ((entry.externalFileAttributes >>> 16) & 0o111)) ||
          (!directory && (entry.externalFileAttributes & 0x10))) invalidBundle();
      seen.add(key);
      if (directory) continue;
      if (!expected.delete(relative) || entry.uncompressedSize > documentLimit || !entry.canDecodeFileData()) invalidBundle();
      total += entry.uncompressedSize;
      if (total > bundleLimit) invalidBundle();
      if (relative !== 'SKILL.md' && !supportExtension.test(relative)) invalidBundle();
      const doc = relative === 'SKILL.md'
        ? pathFor(agentId, 'skill', slug)
        : pathFor(agentId, 'skill_file', `${slug}/${relative}`);
      const stream = await zip.openReadStreamPromise(entry);
      const content = decodeText(await collectBytes(stream, documentLimit));
      validateContent(doc, content, agentId);
      docs.push({ ...doc, content });
    }
    if (expected.size > 0) invalidBundle();
    for (const doc of docs) {
      const relative = doc.path.slice(`agents/${agentId}/skills/${slug}/`.length).toLowerCase();
      const segments = relative.split('/');
      for (let index = 1; index < segments.length; index += 1) {
        const prefix = segments.slice(0, index).join('/');
        if (expectedLower.has(prefix)) invalidBundle();
      }
    }
    return docs;
  } catch (error) {
    if (error.code === 'SENSITIVE_CONTENT') throw error;
    invalidBundle();
  }
}

function invalidBundle() {
  throw new MemobotError('INVALID_SKILL_BUNDLE', 'O pacote oficial da skill está incompleto ou é incompatível com o formato v1.');
}

export async function collectBytes(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) throw new MemobotError('SOURCE_TOO_LARGE', 'A entrada excede o limite de leitura.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
