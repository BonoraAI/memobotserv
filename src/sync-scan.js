import { spawnSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemobotError } from './model.js';

const policy = fileURLToPath(new URL('../sync-security/gitleaks.toml', import.meta.url));
const emptyIgnore = fileURLToPath(new URL('../sync-security/.gitleaksignore', import.meta.url));
const consumerKey = /\bck_[A-Za-z0-9_.~-]{16,}/;
const sensitive = /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|https?):\/\/[^\s/:]+:[^\s/@]+@|\b(?:basic|bearer)[ \t]+[A-Za-z0-9_.~+/=-]{12,}|\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b|["'`]?\b(?:api[ _-]?keys?|client[ _-]?secrets?|mcp[ _-]?(?:credentials?|tokens?)|senhas?|passwords?|set-cookie|cookies?|vault[ _-]?items?|(?:access|refresh|auth)[ _-]?tokens?)\b["'`]?[ \t]*[:=][ \t]*["'`]?[^\s"'`<>{}]{8,}/i;

export function scanDocuments(documents, env) {
  const executable = env.MEMOBOT_SYNC_GITLEAKS;
  if (!executable || !isAbsolute(executable)) scannerFailure();
  const input = [];
  const credentials = [env.MEMOBOT_GITHUB_TOKEN].filter(value => value?.length >= 8);
  for (const { path, content } of documents) {
    if (typeof path !== 'string' || (content !== null && typeof content !== 'string')) {
      throw new MemobotError('INVALID_CONTENT', 'O lote de varredura deve informar caminhos e conteúdo textual.');
    }
    const chunks = content === null ? [path] : [path, content, ...metadataStrings(path, content)];
    for (const chunk of chunks) {
      if (sensitive.test(chunk) || consumerKey.test(chunk) || credentials.some(value => chunk.includes(value))) {
        throw new MemobotError('SENSITIVE_CONTENT', 'A varredura local sinalizou conteúdo parecido com credencial.');
      }
      input.push(chunk, '\n');
    }
  }
  const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => /^systemroot$/i.test(name)));
  const scan = spawnSync(executable, ['stdin', '--config', policy, '--gitleaks-ignore-path', emptyIgnore,
    '--ignore-gitleaks-allow', '--redact=100', '--no-banner', '--no-color', '--exit-code=23',
    '--max-decode-depth=2', '--timeout=30'], {
    input: input.join(''), env: childEnv, stdio: ['pipe', 'ignore', 'ignore'], timeout: 35_000, windowsHide: true,
  });
  if (scan.status === 23) throw new MemobotError('SENSITIVE_CONTENT', 'O Gitleaks sinalizou conteúdo parecido com credencial.');
  if (scan.error || scan.status !== 0) scannerFailure();
}

function metadataStrings(path, content) {
  if (path.endsWith('/profile.json')) {
    try {
      return stringValues(JSON.parse(content));
    } catch {
      throw new MemobotError('INVALID_CONTENT', 'O perfil a varrer deve conter JSON válido.');
    }
  }
  if (path.endsWith('.md') && content.startsWith('<!-- openbot ')) {
    const line = content.slice('<!-- openbot '.length, content.indexOf(' -->\n\n'));
    try {
      return stringValues(JSON.parse(line));
    } catch {
      // Documentos Markdown comuns podem começar com o mesmo comentário.
    }
  }
  return [];
}

function stringValues(value) {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(stringValues) : [];
}

function scannerFailure() {
  throw new MemobotError('SCANNER_UNAVAILABLE', 'O Gitleaks não concluiu a varredura. Confira o executável configurado.');
}
