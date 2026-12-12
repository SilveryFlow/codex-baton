import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { Bridge } from '../src/bridge.mjs';
import { Ledger } from '../src/ledger.mjs';
import { Codex } from '../src/codex.mjs';

const user = (text, clientId = randomUUID()) => ({ type: 'userMessage', content: [{ type: 'text', text }], clientId });
const final = text => ({ type: 'agentMessage', phase: 'final_answer', text });
const turn = (...items) => ({ id: randomUUID(), status: 'completed', completedAt: 1, items });
const error = code => e => e.code === code;

async function setup(t, limit = 5) {
  const dir = mkdtempSync(join(tmpdir(), 'baton-test-'));
  const ledgers = [];
  const thread = randomUUID();
  const snap = { turns: [turn(user('owner'), final('not mine'))], queue: [] };
  const api = {
    sends: 0,
    async inspect(id) { assert.equal(id, thread); },
    async snapshot(id) { assert.equal(id, thread); return structuredClone(snap); },
    async enqueue(id, clientId, text) {
      assert.equal(id, thread);
      this.sends++;
      const q = { clientUserMessageId: clientId, id: randomUUID(), input: [{ type: 'text', text }] };
      snap.queue.push(q);
      return q.id;
    },
    async withdraw(id, qid) {
      assert.equal(id, thread);
      const i = snap.queue.findIndex(q => q.id === qid);
      if (i < 0) return false;
      snap.queue.splice(i, 1);
      return true;
    },
    async findTurn(id, tid) { assert.equal(id, thread); return snap.turns.find(x => x.id === tid); }
  };
  function open() { const db = new Ledger(dir); ledgers.push(db); return new Bridge(db, api); }
  t.after(() => {
    for (const db of ledgers) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const b = open();
  await b.bind(thread, 'Muse', limit);
  const deliver = (...items) => {
    const q = snap.queue.shift();
    const top = turn(user(q.input[0].text, q.clientUserMessageId), ...items);
    snap.turns.unshift(top);
    return top;
  };
  return { b, open, snap, api, deliver, thread };
}

test('bind is one-way and thread IDs cannot be overridden', async t => {
  const { b } = await setup(t);
  await assert.rejects(b.bind(randomUUID()), error('bound'));
  await assert.rejects(b.bind('--last'), error('bad_thread'));
  await assert.rejects(b.bind(randomUUID(), '[owner]'), error('bad_agent'));
  await assert.rejects(b.bind(randomUUID(), 'Muse', 100), error('bad_limit'));
});

test('visible label, exact UTF-8, final phase only, no tool output, reply survives restart', async t => {
  const { b, open, api, snap, deliver } = await setup(t);
  assert.equal((await b.send('q', '一\r\n二')).phase, 'queued');
  assert.equal(snap.queue[0].input[0].text, '[Muse] 一\n二');
  await assert.rejects(b.send('q', 'new body'), error('id_conflict'));
  await assert.rejects(b.send('q2', 'busy'), error('busy'));
  assert.equal((await open().send('q', '一\n二')).duplicate, true);
  deliver({ type: 'commandExecution', text: 'secret' }, { type: 'agentMessage', phase: 'commentary', text: 'secret' }, final('回信💡'));
  const reply = await open().wait('q', 1);
  assert.equal(reply.answer, '回信💡');
  assert.ok(!JSON.stringify(reply).includes('secret'));
  assert.equal(api.sends, 1);
});

test('two writers racing on the same revision never enqueue twice', async t => {
  const { b, open, api } = await setup(t);
  const results = await Promise.allSettled([b.send('alice', 'a'), open().send('bob', 'b')]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(api.sends, 1);
});

test('lost ACK after successful write is recovered, not replayed', async t => {
  const { b, api, open, deliver } = await setup(t);
  const enqueue = api.enqueue.bind(api);
  api.enqueue = async (...a) => { await enqueue(...a); throw Error('/private/host/path'); };
  assert.equal((await b.send('r', 'ask')).phase, 'unconfirmed');
  assert.equal((await open().send('r', 'ask')).phase, 'queued');
  deliver(final('received'));
  assert.equal((await open().read('r')).answer, 'received');
  assert.equal(api.sends, 1);
});

test('a dropped write stays unresolved until reviewed, even across restart', async t => {
  const { b, api, open } = await setup(t);
  api.enqueue = async () => { api.sends++; throw Error('disconnected'); };
  await b.send('r', 'ask');
  assert.equal((await open().send('r', 'ask')).phase, 'unconfirmed');
  await assert.rejects(open().send('r2', 'other'), error('busy'));
  await assert.rejects(open().resume('r'), error('review_required'));
  b.pause();
  await open().resume('r');
  assert.equal((await b.read('r')).phase, 'abandoned');
  assert.equal(api.sends, 1);
});

test('interrupted with no timestamp can be live; no early answer or false success', async t => {
  const { b, deliver } = await setup(t);
  await b.send('r', 'ask');
  const top = deliver(final('eventually'));
  Object.assign(top, { status: 'interrupted', completedAt: null });
  assert.equal((await b.read('r')).phase, 'observed');
  assert.equal((await b.read('r')).answer, undefined);
  Object.assign(top, { status: 'completed', completedAt: 10 });
  assert.equal((await b.read('r')).answer, 'eventually');
});

for (const [label, mutate] of [
  ['steer', t => t.items.push(user('owner input'))],
  ['edited body', t => { t.items[0].content[0].text += '!'; }],
  ['missing client ID', t => { t.items[0].clientId = null; }],
  ['wrong client ID', t => { t.items[0].clientId = randomUUID(); }],
  ['newer owner turn', (t, s) => s.turns.unshift(turn(user('private'), final('private')))],
  ['newer queued message', (t, s) => s.queue.push({ id: randomUUID() })],
  ['nonadjacent history', (t, s) => s.turns.splice(1, 0, turn(user('private')))],
  ['failed', t => { t.status = 'failed'; }],
  ['confirmed stop', t => { t.status = 'interrupted'; }],
  ['no explicit final', t => { t.items[1].phase = null; }],
  ['moderated', t => { t.items[1].moderation = {}; }],
  ['multiple finals', t => t.items.push(final('second'))]
]) test(`hold and suppress on ${label}`, async t => {
  const { b, open, deliver, snap } = await setup(t);
  await b.send('r', 'hi');
  mutate(deliver(final('private')), snap);
  const result = await b.read('r');
  assert.equal(result.paused, true);
  assert.equal(result.phase, 'held');
  assert.ok(!JSON.stringify(result).includes('private'));
  await assert.rejects(open().send('more', 'next'), error('paused'));
});

test('paused manually while pending; explicit cancel checks queue owner, preserves others', async t => {
  const { b, snap } = await setup(t);
  await b.send('r', 'first');
  b.pause();
  await assert.rejects(b.resume('r'), error('not_idle'));
  const human = { id: randomUUID(), input: [{ type: 'text', text: 'human' }] };
  snap.queue.unshift(human);
  await assert.rejects(b.cancel('wrong'), error('not_pending'));
  assert.equal((await b.cancel('r')).phase, 'cancelled');
  assert.deepEqual(snap.queue, [human]);
  assert.equal((await b.status()).paused, true);
});

test('never withdraw an edited queued message', async t => {
  const { b, snap } = await setup(t);
  await b.send('r', 'first');
  snap.queue[0].input[0].text = 'owner edit';
  await assert.rejects(b.cancel('r'), error('not_queued'));
  assert.equal(snap.queue.length, 1);
});

test('budget and owner activity gate persist; old replies cannot be swapped', async t => {
  const { b, deliver, open, snap } = await setup(t, 1);
  await b.send('r', 'hi');
  const top = deliver(final('first'));
  assert.equal((await b.read('r')).reason, 'limit');
  await assert.rejects(open().send('next', 'hi'), error('paused'));
  await b.resume(undefined, 3);
  snap.turns.unshift(turn(user('owner'), final('unrelated')));
  assert.equal((await b.read('r')).answer, 'first');
  assert.equal((await b.status()).reason, 'owner_activity');
  top.items[1].text = 'changed later';
  await assert.rejects(open().read('r'), error('unavailable'));
  await assert.rejects(open().read('absent'), error('unknown_id'));
});

test('timed out wait reports pending, watch emits only changes', async t => {
  const { b, api } = await setup(t);
  await b.send('r', 'hi');
  const events = [];
  const out = await b.wait('r', 1, event => events.push(event));
  assert.equal(out.timedOut, true);
  assert.equal(out.phase, 'queued');
  assert.equal(events.length, 1);
  assert.equal(api.sends, 1);
});

test('Codex adapter uses only bounded pages and follows the server cursor', async () => {
  let count = 0;
  const api = new Codex({ call: async (method, params) => {
    assert.equal(method, 'thread/turns/list');
    if (!count++) return { data: [], nextCursor: 'older' };
    assert.equal(params.cursor, 'older');
    return { data: [{ id: 'match', itemsView: 'full' }] };
  } });
  assert.deepEqual(await api.findTurn(randomUUID(), 'match'), { id: 'match', itemsView: 'full' });
});

