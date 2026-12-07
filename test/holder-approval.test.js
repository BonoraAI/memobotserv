import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import { confirmHolderApply } from '../src/holder-approval.js';

const batchDigest = 'a'.repeat(64);
const head = 'b'.repeat(40);
const path = 'agents/example/memories/example.md';
const preview = {
  agentId: 'example-id', destination: { repository: 'example/private-notes', branch: 'main', repositoryId: 456 },
  batchDigest, head, token: 'never-display-this-value', message: 'untrusted remote message',
  plan: [{ path, action: 'add', content: 'hidden body' }],
};
const denied = { code: 'HOLDER_APPROVAL_REQUIRED' };

function terminal() {
  const input = new PassThrough();
  let screen = '';
  const output = new Writable({ write(data, encoding, done) { screen += data.toString(); done(); } });
  input.isTTY = true;
  output.isTTY = true;
  return { input, output, screen: () => screen };
}

test('both terminal descriptors are required before showing a preview or consuming input', async () => {
  for (const side of ['input', 'output']) {
    const io = terminal();
    io[side].isTTY = false;
    io.input.write('APROVAR ' + batchDigest + '\n');
    await assert.rejects(confirmHolderApply(preview, io), denied);
    assert.equal(io.screen(), '');
    assert.equal(io.input.listenerCount('data'), 0);
    assert.ok(io.input.readableLength > 0);
  }
  const io = terminal();
  io.input.isTTY = false;
  await confirmHolderApply({ plan: [] }, io);
  assert.equal(io.screen(), '');
});

test('only the exact batch is accepted after rendering the destination, ID, hashes and paths', async () => {
  for (const suffix of ['', ' ']) {
    const io = terminal();
    const confirmation = confirmHolderApply(preview, io);
    await nextTurn();
    for (const field of ['example/private-notes', '456', 'example-id', 'main', head, batchDigest, path]) {
      assert.ok(io.screen().includes(field));
    }
    assert.doesNotMatch(io.screen(), /never-display|hidden body|untrusted remote message/);
    io.input.write('APROVAR ' + batchDigest + suffix + '\n');
    if (suffix) await assert.rejects(confirmation, denied);
    else await confirmation;
    assert.equal(io.input.listenerCount('data'), 0);
  }
});

test('promotion displays the v1 writer warning and requires MIGRAR-V2 for the bound batch', async () => {
  const migration = { ...preview, plan: [...preview.plan, { path: 'memobot.json', action: 'schema' }] };
  for (const phrase of ['APROVAR', 'MIGRAR-V2']) {
    const io = terminal();
    const confirmation = confirmHolderApply(migration, io);
    await nextTurn();
    assert.match(io.screen(), /Pause todos os escritores v1/);
    assert.match(io.screen(), /defaults.*documentos legados/);
    assert.match(io.screen(), /memobot\.json/);
    io.input.write(phrase + ' ' + batchDigest + '\r\n');
    if (phrase === 'APROVAR') await assert.rejects(confirmation, denied);
    else await confirmation;
  }
});

test('EOF, incomplete lines, interruption and unsafe metadata fail closed', async () => {
  for (const cancel of [io => io.input.end(), io => io.input.end('APROVAR ' + batchDigest),
    () => process.emit('SIGINT')]) {
    const io = terminal();
    const confirmation = confirmHolderApply(preview, io);
    await nextTurn();
    cancel(io);
    await assert.rejects(confirmation, denied);
    assert.equal(io.input.listenerCount('data'), 0);
  }
  for (const altered of [{ ...preview, head: head + '\nspoof' }, { ...preview, plan: [{ path: path + '\x1b[2J', action: 'add' }] },
    { ...preview, destination: { ...preview.destination, repository: 'example/notes\nspoof' } },
    { ...preview, plan: [{ path: 'agents/example/memories/' + ['ghp', 'fictional'.repeat(3)].join('_') + '.md', action: 'add' }] }]) {
    const io = terminal();
    await assert.rejects(confirmHolderApply(altered, io), denied);
    assert.equal(io.screen(), '');
  }
});

test('a failed preview write never starts the confirmation reader', async () => {
  const io = terminal();
  const failed = new Writable({ write(data, encoding, done) { done(new Error('untrusted device error')); } });
  failed.isTTY = true;
  await assert.rejects(confirmHolderApply(preview, { input: io.input, output: failed }), denied);
  assert.equal(io.input.listenerCount('data'), 0);
});
