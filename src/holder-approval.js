import { createInterface } from 'node:readline';
import { ownerPattern, repoPattern } from './install-github.js';
import { assertNoPrivateMaterial, logicalId, MemobotError } from './model.js';

function refused() {
  return new MemobotError('HOLDER_APPROVAL_REQUIRED', 'A gravação do titular exige confirmação exata em um terminal interativo.');
}

function approval(preview) {
  const { destination, agentId, head, batchDigest, plan } = preview;
  const repository = destination?.repository;
  if (typeof repository !== 'string') throw refused();
  const [owner, repo, extra] = repository.split('/');
  if (extra !== undefined || !repo || !ownerPattern.test(owner) || !repoPattern.test(repo) ||
      !Number.isSafeInteger(destination.repositoryId) || destination.repositoryId <= 0 ||
      typeof destination.branch !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,99}$/i.test(destination.branch) ||
      !logicalId.safeParse(agentId).success || typeof head !== 'string' || !/^[a-f0-9]{40}$/.test(head) ||
      typeof batchDigest !== 'string' || !/^[a-f0-9]{64}$/.test(batchDigest) || !Array.isArray(plan)) throw refused();
  const paths = plan.map(change => {
    if (change?.action === 'schema' && change.path === 'memobot.json') return '  Migrar  memobot.json';
    if (change?.action !== 'add' && change?.action !== 'update') throw refused();
    const parts = typeof change.path === 'string' && /^agents\/([^/]+)\/(memories|learnings)\/([^/]+)\.md$/.exec(change.path);
    if (!parts || !logicalId.safeParse(parts[1]).success || !logicalId.safeParse(parts[3]).success) throw refused();
    return '  ' + (change.action === 'add' ? 'Criar' : 'Atualizar') + '  ' + change.path;
  });
  const migrate = plan.some(change => change.action === 'schema');
  const expected = (migrate ? 'MIGRAR-V2 ' : 'APROVAR ') + batchDigest;
  const lines = [
    'Repositório  ' + repository + ' (ID ' + destination.repositoryId + ')',
    'Branch  ' + destination.branch,
    'ID do titular  ' + agentId,
    'Head  ' + head,
    'Lote  ' + batchDigest,
    'Arquivos que serão gravados', ...paths,
  ];
  if (migrate) lines.push('Pause todos os escritores v1 antes de confirmar a migração.',
    'A migração preserva os defaults da configuração e os documentos legados.');
  lines.push('Para confirmar, digite exatamente a linha abaixo e pressione Enter.', expected, '');
  const message = lines.join('\n');
  try {
    assertNoPrivateMaterial(message);
  } catch {
    throw refused();
  }
  return { expected, message };
}

export async function confirmHolderApply(preview, { input = process.stdin, output = process.stderr } = {}) {
  if (Array.isArray(preview?.plan) && preview.plan.length === 0) return;
  if (input?.isTTY !== true || output?.isTTY !== true || input.destroyed || input.readableEnded ||
      output.destroyed || output.writableEnded || !preview) throw refused();
  const { expected, message } = approval(preview);
  await new Promise((resolve, reject) => {
    let reader;
    let finished = false;
    let writing = true;
    const cancel = () => finish(false);
    function finish(accepted) {
      if (finished) return;
      finished = true;
      input.off('end', cancel).off('close', cancel).off('error', cancel);
      output.off('close', cancel);
      if (!writing) output.off('error', cancel);
      process.off('SIGINT', cancel);
      reader?.close();
      if (accepted) resolve();
      else reject(refused());
    }
    // Register EOF before readline so an unterminated final line cannot give approval.
    input.once('end', cancel).once('close', cancel).once('error', cancel);
    output.once('close', cancel).once('error', cancel);
    process.once('SIGINT', cancel);
    try {
      output.write(message, error => {
        writing = false;
        // Writable streams emit 'error' after invoking the failed write callback.
        if (error) {
          setImmediate(() => {
            cancel();
            output.off('error', cancel);
          });
          return;
        }
        if (finished) {
          output.off('error', cancel);
          return;
        }
        try {
          reader = createInterface({ input, terminal: false, crlfDelay: Infinity });
          reader.once('line', line => finish(line === expected));
          reader.once('close', cancel).once('SIGINT', cancel).once('error', cancel);
        } catch {
          cancel();
        }
      });
    } catch {
      writing = false;
      cancel();
    }
  });
}
