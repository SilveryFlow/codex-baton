import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { mcp, readOne, dispatch, validate } from '../src/protocol.mjs';
import { Rpc } from '../src/codex.mjs';
import { problem } from '../src/errors.mjs';

const bytes = data => Readable.from([Buffer.from(data)]);
const error = code => err => err.code === code;
test('relay validates a single JSON request to EOF, preserves UTF-8 and shell characters', async () => {
  const request = { op: 'ask', id: 'stable-5', text: '远程🪐 "Q"\n; & | $() /? --', timeout: 5 };
  const input = Buffer.from('\ufeff' + JSON.stringify(request) + '\r\n');
  assert.deepEqual(await readOne(Readable.from([input.subarray(0, 45), input.subarray(45)])), request);
  await assert.rejects(readOne(bytes('{}\n{}')), error('bad_json'));
  await assert.rejects(readOne(bytes(Buffer.from([255]))), error('bad_json'));
  await assert.rejects(readOne(bytes(' '.repeat(131073))), error('too_large'));
});

test('owner commands, target injection and unvalidated extra arguments are rejected', () => {
  for (const op of ['bind', 'resume', 'pause', 'cancel', 'doctor', 'turn/start', '__proto__', 'constructor', null]) {
    assert.throws(() => validate({ op }), error('bad_op'));
  }
  for (const arg of ['threadId', 'agent', 'cmd', 'exe', 'home', 'approvalPolicy', 'timeout', '__proto__']) {
    assert.throws(() => validate({ op: 'status', [arg]: 'bad' }), error('bad_args'));
  }
  for (const id of ['../file', '--all', '', 'bad id', 7, 'x'.repeat(65)]) {
    assert.throws(() => validate({ op: 'read', id }), error('bad_id'));
  }
  for (const text of [' ', '\0', '\u001b[32m', '\ud800', '字'.repeat(6000)]) {
    assert.throws(() => validate({ op: 'send', id: 'x', text }), error('bad_text'));
  }
  for (const timeout of ['9', 0, -1, 301, 2.4, null]) {
    assert.throws(() => validate({ op: 'ask', id: 'x', text: 'x', timeout }), error('bad_timeout'));
  }
});

test('invalid timeout cannot cause even a single write; ask calls send then wait', async () => {
  const calls = [];
  const b = { send: async () => calls.push('send'), wait: async () => calls.push('wait') };
  const input = { op: 'ask', id: 'a', text: 'hi' };
  await assert.rejects(dispatch(b, { ...input, timeout: -5 }), error('bad_timeout'));
  assert.deepEqual(calls, []);
  await dispatch(b, input);
  assert.deepEqual(calls, ['send', 'wait']);
  assert.equal(JSON.stringify(problem(Error('secret path'))).includes('secret path'), false);
});

function session(invoke) {
  const wire = new PassThrough();
  const out = [];
  const done = mcp(wire, msg => out.push(msg), invoke);
  const send = (method, id, params) => wire.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  function init() {
    send('initialize', 1, { protocolVersion: '2025-06-18' });
    send('notifications/initialized');
  }
  return { wire, send, done, init, out };
}
test('MCP handshake, discoverable tools, valid result, rejected smuggling, redacted errors', async () => {
  const calls = [];
  const s = session(async r => { calls.push(r); if (r.op === 'read') throw Error('private'); return { ok: true }; });
  s.wire.write('bad json\n');
  s.send('tools/list', 0);
  s.init();
  s.send('tools/list', 2);
  s.send('tools/call', 3, { name: 'baton_status' });
  s.send('tools/call', 4, { name: 'baton_status', arguments: { op: 'send' } });
  s.send('tools/call', 5, { name: 'baton_read', arguments: { id: 'r1' } });
  s.send('tools/call', 6, { name: 'baton_resume' });
  s.send('tools/call', 7, { name: 'baton_ask', arguments: { id: 'z', text: 'ok', threadId: 'other' } });
  await tick();
  s.wire.end(); await s.done;
  const byId = id => s.out.find(r => r.id === id);
  assert.equal(byId(null).error.code, -32700);
  assert.equal(byId(0).error.code, -32002);
  assert.equal(byId(1).result.protocolVersion, '2025-06-18');
  assert.deepEqual(byId(2).result.tools.map(t => t.name), ['baton_status','baton_send','baton_ask','baton_read','baton_wait','baton_channels','baton_threads','baton_new']);
  assert.deepEqual(JSON.parse(byId(3).result.content[0].text), { ok: true });
  assert.equal(byId(4).error.code, -32602);
  assert.equal(byId(5).result.isError, true);
  assert.equal(byId(6).error.code, -32602);
  assert.equal(byId(7).result.isError, true);
  assert.ok(!JSON.stringify(s.out).includes('private'));
  assert.deepEqual(calls, [{ op: 'status' }, { op: 'read', id: 'r1' }]);
});

test('MCP cancellation stops the wait without interrupting the desktop', async () => {
  let aborted = false;
  const s = session((r, signal) => new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve({}); })));
  s.init();
  s.send('tools/call', 2, { name: 'baton_wait', arguments: { id: 'x' } });
  await tick();
  s.send('ping', 3);
  s.send('notifications/cancelled', undefined, { requestId: 2 });
  await tick();
  assert.ok(aborted);
  assert.equal(s.out.some(m => m.id === 2), false);
  assert.equal(s.out.some(m => m.id === 3), true);
  s.wire.end(); await s.done;
});

test('RPC fails closed on missing binary, broken JSON or a stalled process', async () => {
  const r1 = new Rpc({ exe: 'not-a-codex-binary-missing-987' });
  await assert.rejects(r1.init(), error('codex_closed'));
  const r2 = new Rpc({ exe: process.execPath, args: ['-e', `console.log('not JSON')`] });
  await assert.rejects(r2.init(), error('codex_closed'));
  const r3 = new Rpc({ exe: process.execPath, args: ['-e', `process.stdin.resume()`], timeout: 120 });
  await assert.rejects(r3.init(), error('codex_timeout'));
});

