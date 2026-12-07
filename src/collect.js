import { parseArgs } from 'node:util';
import { beginDaily, dailyRoots, parseJson, recordDaily, sealDaily } from './daily-stage.js';
import { MemobotError } from './model.js';
import { collectBytes } from './sync-files.js';
import { scanDocuments } from './sync-scan.js';

try {
  const args = options();
  if (args.help) {
    console.log('node src/collect.js --begin');
    console.log('node src/collect.js --record --run-id ID  (um registro JSON UTF-8 por stdin)');
    console.log('node src/collect.js --seal --run-id ID');
  } else {
    const env = process.env;
    const roots = dailyRoots(env);
    let result;
    if (args.begin) {
      result = await beginDaily(roots, env);
    } else if (args.record) {
      const input = parseJson(await collectBytes(process.stdin, 2 * 1024 * 1024));
      result = await recordDaily(args['run-id'], input, roots, env);
    } else {
      result = await sealDaily(args['run-id'], roots, env, docs => scanDocuments(docs, {
        MEMOBOT_SYNC_GITLEAKS: env.MEMOBOT_SYNC_GITLEAKS, SystemRoot: env.SystemRoot,
      }));
    }
    console.log(JSON.stringify(result));
  }
} catch (error) {
  const code = error instanceof MemobotError ? error.code : 'COLLECT_FAILED';
  const message = error instanceof MemobotError ? error.message : 'A coleta diária não foi concluída.';
  console.error(JSON.stringify({ error: code, message }));
  process.exitCode = { SENSITIVE_CONTENT: 2, SCANNER_UNAVAILABLE: 2, INCOMPLETE_EXPORT: 3, INCONSISTENT_COLLECT: 3 }[code] ?? 1;
}

function options() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      help: { type: 'boolean' }, begin: { type: 'boolean' }, record: { type: 'boolean' },
      seal: { type: 'boolean' }, 'run-id': { type: 'string' },
    } }));
  } catch {
    invalidArguments();
  }
  if (values.help) return values;
  if ([values.begin, values.record, values.seal].filter(Boolean).length !== 1 ||
      (values.begin ? values['run-id'] !== undefined : !values['run-id'])) invalidArguments();
  return values;
}

function invalidArguments() {
  throw new MemobotError('INVALID_ARGUMENTS', 'Argumentos inválidos para a coleta diária. Consulte --help.');
}
