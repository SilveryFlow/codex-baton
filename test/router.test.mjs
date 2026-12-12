import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Ledger } from '../src/ledger.mjs';
import { configure, route, deepLink } from '../src/router.mjs';
import { Bridge } from '../src/bridge.mjs';
import { Codex } from '../src/codex.mjs';
import { desktop } from '../src/desktop.mjs';
import { validate } from '../src/protocol.mjs';

const error = code => e => e.code === code;
const fresh = { op: 'new', channel: 'alpha', id: 'first', text: 'hello' };
const msg = { op: 'send', id: 'one', text: 'hello' };
function setup(t, before) {
  const dir = mkdtempSync(join(tmpdir(), 'baton-routes-'));
  const connections = [];
  t.after(() => { for (const db of connections) db.close(); rmSync(dir, { recursive: true, force: true }); });
  before?.(dir);
  const open = (name, remote = false) => {
    const db = new Ledger(dir, name, remote);
    connections.push(db);
    return db;
  };
  const host = open();
  const snapshots = new Map();
  function existing() {
    const id = randomUUID();
    snapshots.set(id, { queue: [], turns: [{ id: randomUUID(), status: 'completed', items: [] }] });
    return id;
  }
  const api = {
    creates: 0, sends: 0,
    async eligible(id) { assert.ok(snapshots.has(id)); },
    async inspect(id) { assert.ok(snapshots.has(id)); },
    async snapshot(id) { return structuredClone(snapshots.get(id)); },
    async enqueue(id, client, text) {
      this.sends++;
      const q = { clientUserMessageId: client, id: randomUUID(), input: [{ type: 'text', text }] };
      snapshots.get(id).queue.push(q);
      return q.id;
    },
    async create(cwd, name) {
      this.creates++; assert.equal(cwd, dir); assert.match(name, /^\[Muse\] /);
      const id = randomUUID(); snapshots.set(id, { turns: [], queue: [] }); return id;
    }
  };
  const peer = input => route(open('default', true), api, input);
  return { dir, open, api, peer, existing, snapshots, host };
}

test('v1 ledger migration preserves paused default and scoped receipts', async t => {
  const thread = randomUUID();
  const { host, open } = setup(t, dir => {
    const old = new DatabaseSync(join(dir, 'baton.sqlite'));
    old.exec('CREATE TABLE channel(slot INTEGER PRIMARY KEY,data TEXT); CREATE TABLE receipts(id TEXT PRIMARY KEY,data TEXT);');
    old.prepare('INSERT INTO channel VALUES(1,?)').run(JSON.stringify({ thread, rev: 9, pause: 'manual', used: 1, limit: 2 }));
    old.prepare('INSERT INTO receipts VALUES(?,?)').run('r1', JSON.stringify({ id: 'r1', phase: 'cancelled' }));
    old.close();
  });
  assert.equal(host.state().rev, 9);
  assert.equal(host.state().pause, 'manual');
  assert.equal(host.routeOf(thread), 'default');
  assert.equal(open('default', true).receipt('r1').phase, 'cancelled');
  assert.equal(open('beta', true).receipt('r1'), null);
});

test('default policy: aliases only, never consume a fresh slot or expose private metadata', async t => {
  const { peer, api, existing, open } = setup(t);
  const id = existing();
  await assert.rejects(peer({ op: 'threads' }), error('forbidden'));
  await assert.rejects(peer({ ...msg, channel: id }), error('forbidden'));
  await assert.rejects(peer(fresh), error('new_disabled'));
  await new Bridge(open('approved'), api).bind(id);
  const data = await peer({ op: 'channels' });
  assert.equal(data.channels[0].channel, 'approved');
  assert.ok(!JSON.stringify(data).includes(id));
  assert.equal(api.creates + api.sends, 0);
});

test('UUID and alias share a single budget, receipt and pause, even with all enabled', async t => {
  const { peer, api, existing, open, host } = setup(t);
  const id = existing();
  await new Bridge(open('demo'), api).bind(id);
  configure(host, { existing: 'all' });
  await peer({ ...msg, channel: 'Demo' });
  assert.equal((await peer({ ...msg, channel: id.toUpperCase() })).duplicate, true);
  await assert.rejects(new Bridge(open('dup'), api).bind(id), error('bound'));
  assert.equal((await peer({ op: 'status', channel: id })).remaining, 0);
  new Bridge(open('demo'), api).pause();
  assert.equal((await peer({ op: 'status', channel: id })).paused, true);
  assert.equal(api.sends, 1);
});

test('automatic route revoked when all is turned off, manual route unchanged', async t => {
  const { peer, api, existing, open, host } = setup(t);
  const id = existing();
  await new Bridge(open('demo'), api).bind(existing());
  configure(host, { existing: 'all' });
  await peer({ ...msg, channel: id });
  configure(host, { existing: 'bound' });
  await assert.rejects(peer({ op: 'read', id: 'one', channel: id }), error('forbidden'));
  assert.deepEqual((await peer({ op: 'channels' })).channels.map(c => c.channel), ['demo']);
  assert.equal((await peer({ op: 'status', channel: 'demo' })).phase, 'idle');
});

test('concurrent creation reserves a single slot; alias and content cannot be repurposed', async t => {
  const { api, peer, host, dir } = setup(t);
  configure(host, { new: '1', workspace: dir });
  const race = await Promise.allSettled([peer(fresh), peer(fresh), peer({ ...fresh, channel: 'beta' })]);
  assert.equal(race.filter(v => v.status === 'fulfilled').length, 1);
  const replay = await peer(fresh);
  assert.equal(replay.created, false);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.phase, 'queued');
  assert.equal(host.policy().create, 0);
  await assert.rejects(peer({ ...fresh, text: 'changed' }), error('channel_exists'));
  assert.equal(api.creates, 1); assert.equal(api.sends, 1);
});

test('creation crash cannot silently retry or start another model', async t => {
  const { api, host, dir, peer } = setup(t);
  configure(host, { new: '2', workspace: dir });
  api.create = async () => { throw Error('connection dropped'); };
  await assert.rejects(peer(fresh), /connection dropped/);
  await assert.rejects(peer(fresh), error('creation_pending'));
  assert.equal(host.policy().create, 1);
  assert.equal(api.sends, 0);
  assert.equal((await peer({ op: 'channels' })).channels.length, 0);
});

test('desktop consumes only previously approved, fresh UUID requests and only once', async t => {
  const { peer, host, dir } = setup(t);
  configure(host, { new: 1, workspace: dir });
  const sent = await peer(fresh);
  await peer(fresh);
  const opened = [], out = [];
  const opener = async id => { opened.push(id); return { url: deepLink(id) }; };
  await desktop(host, r => out.push(r), true, opener);
  await desktop(host, r => out.push(r), true, opener);
  assert.deepEqual(opened, [sent.thread]);
  assert.equal(out[0].url, `codex://threads/${sent.thread}`);
  assert.equal(out[1].launchRequested, false);
  assert.throws(() => deepLink('new?prompt=example'), error('bad_thread'));
});

test('operator lock blocks all peer operations and clears outstanding launch requests', async t => {
  const { peer, host, dir } = setup(t);
  configure(host, { new: 1, workspace: dir });
  await peer(fresh);
  configure(host, { locked: 'on' });
  for (const input of [fresh, { op: 'channels' }, { op: 'status', channel: 'alpha' }]) await assert.rejects(peer(input), error('locked'));
  configure(host, { locked: 'off' });
  assert.equal(host.takeWake(), null);
  assert.equal((await peer({ op: 'status', channel: 'alpha' })).phase, 'queued');
});

test('a locked gate wins a race against the first message preflight', async t => {
  const { peer, api, host, dir } = setup(t);
  configure(host, { new: 1, workspace: dir });
  const snapshot = api.snapshot.bind(api);
  api.snapshot = async id => { configure(host, { locked: 'on' }); return snapshot(id); };
  await assert.rejects(peer(fresh), error('locked'));
  assert.equal(api.sends, 0);
});

test('thread directory does not leak preview, file path, other IDs or hidden children', async () => {
  const id = randomUUID();
  const good = { id, source: 'vscode', name: 'Known', preview: 'private', cwd: 'private', updatedAt: 10 };
  const api = new Codex({ call: async (method, params) => {
    assert.equal(method, 'thread/list');
    assert.equal(params.archived, false);
    assert.equal(params.currentAccountOnly, true);
    assert.deepEqual(params.includedThreadIds, [id]);
    return { data: [good, ...[{id:randomUUID()},{archived:true},{parentThreadId:'p'},{ephemeral:true},
      {attachedToThreadId:'p'},{source:'exec'},{canAcceptDirectInput:false}].map(x => ({...good,...x}))] };
  } });
  assert.deepEqual((await api.directory({ only:id })).threads, [{ thread:id, title:'Known', updatedAt:10 }]);
});

test('remote schema never accepts process overrides, traversal, owner fields or invalid creation options', () => {
  for (const channel of ['../file','--a','a/b','', 'default', randomUUID(), 'x'.repeat(49)]) {
    assert.throws(() => validate({ ...fresh, channel }), error('bad_channel'));
  }
  for (const key of ['cwd','workspace','locked','existing','limit','model','command','sandbox','agent','threadId']) {
    assert.throws(() => validate({ ...fresh, [key]: 'host' }), error('bad_args'));
  }
  assert.throws(() => validate({ ...fresh, title: 'two\nlines' }), error('bad_args'));
  assert.throws(() => validate({ op: 'threads', limit: 51 }), error('bad_limit'));
  assert.throws(() => validate({ op: 'policy' }), error('bad_op'));
});
