import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { lab } from './lab.mjs';

const cli = fileURLToPath(new URL('../bin/codex-baton.mjs', import.meta.url));
async function mcpRead(l, id, channel) {
  const p = spawn(process.execPath, [cli, 'mcp'], { env: l.env, cwd: l.dir, windowsHide: true, timeout: 25000 });
  const reader = createInterface({ input: p.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const send = (id, method, params) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const receive = async id => {
    const { value } = await reader.next();
    assert.ok(value, 'Expected an MCP response');
    const packet = JSON.parse(value);
    assert.equal(packet.id, id);
    assert.ok(packet.result, value);
    return packet.result;
  };
  try {
    send(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
    await receive(1);
    send(undefined, 'notifications/initialized');
    send(2, 'tools/call', { name: 'baton_read', arguments: { id, channel } });
    return JSON.parse((await receive(2)).content[0].text);
  } finally { p.stdin.end(); }
}

function call(l, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env: l.env, cwd: l.dir, windowsHide: true, timeout: 50000 });
    let out = '', err = '';
    child.stdout.setEncoding('utf8').on('data', x => { out += x; });
    child.stderr.setEncoding('utf8').on('data', x => { err += x; });
    child.on('error', reject);
    child.on('close', code => {
      try { resolve({ ...JSON.parse(out), code }); }
      catch { reject(Error(`Bad CLI output (${code}): ${out} ${err}`)); }
    });
    child.stdin.end(input && JSON.stringify(input));
  });
}

test('real Codex: separate owner, CLI & SSH-style relay across restarts; offline loopback model', { timeout: 100000 }, async t => {
  const l = await lab();
  t.after(() => l.cleanup());
  const { id, api, requests } = l;
  const probe = await call(l, ['doctor', id]);
  assert.equal(probe.baselineReady, true, JSON.stringify(probe));
  t.diagnostic(`Codex ${probe.version}; private test home; no real model`);
  const bound = await call(l, ['bind', id, '--agent', 'Muse', '--limit', '3']);
  assert.equal(bound.remaining, 3, JSON.stringify(bound));
  const text = '你好，Codex\nA "quote" $HOME & 中文 🪐';
  const req = { op: 'ask', id: 'muse-42', text, timeout: 35 };
  const reply = await call(l, ['relay'], req);
  assert.equal(reply.phase, 'completed', JSON.stringify(reply));
  assert.equal(reply.answer, '本地回声 2');
  assert.equal(reply.remaining, 2);
  assert.equal((await mcpRead(l, req.id)).answer, reply.answer);
  const { turns, queue } = await api.snapshot(id);
  assert.equal(queue.length, 0);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].items.find(i => i.type === 'userMessage').content[0].text, `[Muse] ${text}`);
  assert.equal((await call(l, ['relay'], req)).answer, reply.answer);
  assert.equal((await call(l, ['relay'], { ...req, text: 'changed' })).error, 'id_conflict');
  assert.equal(requests.length, 2);
  const ledger = readFileSync(join(l.env.BATON_HOME, 'baton.sqlite'));
  assert.ok(!ledger.includes(Buffer.from('本地回声')) && !ledger.includes(Buffer.from('你好')));
  await l.human('Private owner intervention.');
  const blocked = await call(l, ['send', 'blocked', 'must not queue']);
  assert.equal(blocked.error, 'paused', JSON.stringify(blocked));
  const status = await call(l, ['relay'], { op: 'status' });
  assert.equal(status.reason, 'owner_activity');
  assert.ok(!JSON.stringify(status).includes('Private'));
  assert.equal((await call(l, ['read', 'muse-42'])).answer, '本地回声 2');
  assert.equal((await call(l, ['resume', '--limit', '1'])).remaining, 1);
  assert.equal((await call(l, ['pause'])).paused, true);
  assert.equal((await call(l, ['relay'], { op: 'resume' })).error, 'bad_op');
  assert.equal((await api.snapshot(id)).queue.length, 0);
  assert.equal(requests.length, 3);
});


test('real Codex: offline owner does not get auto-resumed; cancel only our queued input', { timeout: 55000 }, async t => {
  const l = await lab();
  t.after(() => l.cleanup());
  l.owner.close();
  const bound = await call(l, ['bind', l.id]);
  assert.equal(bound.remaining, 1, JSON.stringify(bound));
  const request = { op: 'send', id: 'offline-1', text: 'Must remain queued.' };
  const sent = await call(l, ['relay'], request);
  assert.equal(sent.phase, 'queued', JSON.stringify(sent));
  const blocked = await call(l, ['relay'], { op: 'send', id: 'offline-2', text: 'No second delivery.' });
  assert.equal(blocked.error, 'paused');
  const cancel = await call(l, ['cancel', 'offline-1']);
  assert.equal(cancel.phase, 'cancelled', JSON.stringify(cancel));
  assert.equal((await l.api.snapshot(l.id)).queue.length, 0);
  assert.equal(l.requests.length, 1);
  assert.equal((await call(l, ['read', 'offline-1'])).phase, 'cancelled');
});


test('real Codex: create once, name, release, queue, open by ID and keep conversations separate', { timeout: 100000 }, async t => {
  const l = await lab();
  t.after(() => l.cleanup());
  const peer = input => call(l, ['relay'], input);
  const fresh = { op: 'new', id: 'hello', channel: 'design', title: '测试新会话', text: '我的第一条消息' };
  assert.equal((await peer(fresh)).error, 'new_disabled');
  assert.equal((await peer({ op: 'threads' })).error, 'forbidden');
  assert.equal((await peer({ op: 'send', id: 'hello', text: 'rejected', channel: l.id })).error, 'forbidden');
  const configured = await call(l, ['policy', '--existing', 'all', '--new', '1', '--workspace', l.dir, '--limit', '2']);
  assert.equal(configured.policy.create, 1, JSON.stringify(configured));
  const list = await peer({ op: 'threads', limit: 3 });
  assert.equal(list.threads[0].thread, l.id, JSON.stringify(list));
  assert.deepEqual(Object.keys(list.threads[0]).sort(), ['thread', 'title', 'updatedAt']);
  const a = await peer(fresh);
  assert.equal(a.phase, 'queued', JSON.stringify(a));
  assert.equal(a.created, true);
  assert.notEqual(a.thread, l.id);
  assert.equal(a.url, `codex://threads/${a.thread}`);
  assert.equal(l.requests.length, 1, 'No new model call before a desktop attaches');
  const queued = await l.api.snapshot(a.thread);
  assert.equal(queued.queue[0].input[0].text, '[Muse] 我的第一条消息');
  assert.equal(queued.turns.length, 0);
  const duplicate = await peer(fresh);
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.thread, a.thread);
  assert.equal((await peer({ ...fresh, title: 'different' })).error, 'channel_exists');
  assert.equal((await peer({ ...fresh, channel: 'other' })).error, 'new_disabled');
  // Emulate only the desktop's act of attaching. No resume in production code.
  const opened = await l.owner.call('thread/resume', { threadId: a.thread });
  assert.equal(opened.thread.id, a.thread);
  const got = await peer({ op: 'wait', channel: 'design', id: 'hello', timeout: 30 });
  assert.equal(got.answer, '本地回声 2', JSON.stringify(got));
  const byTitle = await peer({ op: 'threads', search: '测试新会话' });
  assert.equal(byTitle.threads[0].thread, a.thread, JSON.stringify(byTitle));
  assert.equal(byTitle.threads[0].title, '[Muse] 测试新会话');
  const other = await peer({ op: 'ask', channel: l.id, id: 'hello', text: 'second conversation', timeout: 30 });
  assert.equal(other.answer, '本地回声 3', JSON.stringify(other));
  assert.equal((await mcpRead(l, 'hello', 'design')).answer, '本地回声 2');
  assert.equal((await mcpRead(l, 'hello', l.id)).answer, '本地回声 3');
  assert.equal((await peer({ op: 'channels' })).channels.length, 2);
  await call(l, ['policy', '--existing', 'bound']);
  assert.equal((await peer({ op: 'channels' })).channels.length, 1);
  assert.equal((await peer({ op: 'read', channel: l.id, id: 'hello' })).error, 'forbidden');
  assert.equal((await peer({ op: 'read', channel: a.thread, id: 'hello' })).answer, '本地回声 2');
  assert.equal(l.requests.length, 3);
});
