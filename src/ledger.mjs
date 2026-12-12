import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { BatonError, check } from './errors.mjs';

export function home() {
  const dir = process.env.BATON_HOME || join(process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'codex-baton');
  check(isAbsolute(dir), 'bad_home', 'BATON_HOME must be an absolute local path.');
  return dir;
}

const defaults = { existing: 'bound', create: 0, workspace: null, agent: 'Muse', limit: 1, locked: false };
const parse = row => row ? JSON.parse(row.data) : null;

// One connection per request; every receipt key includes its immutable route.
// v1 is migrated in the same transaction as schema creation, never copied out
// to a different home. No prompts or replies are stored in this database.
export class Ledger {
  #db;
  constructor(dir = home(), channel = 'default', remote = false) {
    this.channel = channel;
    this.remote = remote;
    mkdirSync(dir, { mode: 0o700, recursive: true });
    const db = this.#db = new DatabaseSync(join(dir, 'baton.sqlite'));
    try {
      db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
      if (db.prepare('PRAGMA user_version').get().user_version !== 2) this.transaction(() => {
        const version = db.prepare('PRAGMA user_version').get().user_version;
        if (version === 2) return;
        check(version === 0, 'ledger_version', 'Unsupported ledger version.');
        db.exec(`CREATE TABLE routes (name TEXT PRIMARY KEY, thread TEXT UNIQUE, data TEXT NOT NULL);
          CREATE TABLE messages (name TEXT, id TEXT, data TEXT NOT NULL, PRIMARY KEY(name,id));
          CREATE TABLE settings (slot INTEGER PRIMARY KEY CHECK(slot=1), data TEXT NOT NULL);
          CREATE TABLE wake (name TEXT PRIMARY KEY, client TEXT NOT NULL, expires INTEGER NOT NULL);`);
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='channel'").get()) {
          const old = parse(db.prepare('SELECT data FROM channel WHERE slot=1').get());
          if (old) {
            db.prepare('INSERT INTO routes VALUES(?,?,?)').run('default', old.thread, JSON.stringify({ ...old, origin: 'bound' }));
            db.exec("INSERT INTO messages SELECT 'default',id,data FROM receipts");
          }
          db.exec('ALTER TABLE channel RENAME TO v1_channel; ALTER TABLE receipts RENAME TO v1_receipts;');
        }
        db.exec('PRAGMA user_version=2;');
      });
    } catch (e) { db.close(); throw e; }
  }
  close() { this.#db.close(); }
  transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); this.#db.exec('COMMIT'); return value; }
    catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }
  policy() {
    return { ...defaults, ...parse(this.#db.prepare('SELECT data FROM settings WHERE slot=1').get()) };
  }
  #writePolicy(p) {
    this.#db.prepare('INSERT OR REPLACE INTO settings VALUES(1,?)').run(JSON.stringify(p));
    return p;
  }
  updatePolicy(changes) {
    check(!this.remote, 'forbidden', 'Owner action only.');
    return this.transaction(() => {
      if (changes.locked) this.#db.exec('DELETE FROM wake');
      return this.#writePolicy({ ...this.policy(), ...changes });
    });
  }
  guard(s) {
    if (!this.remote) return;
    const p = this.policy();
    check(!p.locked, 'locked', 'The owner locked the remote interface.');
    check(s?.origin !== 'auto' || p.existing === 'all', 'forbidden', 'This thread is not shared.');
  }
  routeOf(thread) {
    return this.#db.prepare('SELECT name FROM routes WHERE thread=?').get(thread)?.name;
  }
  channels() {
    this.guard();
    const all = !this.remote || this.policy().existing === 'all';
    return this.#db.prepare('SELECT name,data FROM routes ORDER BY name').all().flatMap(row => {
      const s = parse(row);
      if (this.remote && (!s.thread || (!all && s.origin === 'auto'))) return [];
      return [{ channel: row.name, origin: s.origin, paused: Boolean(s.pause), pending: s.active,
        remaining: Math.max(0, s.limit - s.used), ...(!this.remote && { thread: s.thread, reason: s.pause }) }];
    });
  }
  state() {
    const s = parse(this.#db.prepare('SELECT data FROM routes WHERE name=?').get(this.channel));
    this.guard(s);
    return s;
  }
  receipt(id) {
    this.state();
    return parse(this.#db.prepare('SELECT data FROM messages WHERE name=? AND id=?').get(this.channel, id));
  }
  reserveCreation(key) {
    return this.transaction(() => {
      const s = this.state();
      if (s) {
        check(s.origin === 'new' && s.creationKey === key, 'channel_exists', 'Choose a fresh channel or repeat the identical new request.');
        check(s.thread, 'creation_pending', 'Creation is pending or unconfirmed. Do not create a second thread.');
        return { state: s, fresh: false };
      }
      const p = this.policy();
      check(p.create > 0 && p.workspace, 'new_disabled', 'The owner must grant a new-thread slot and workspace locally.');
      this.#writePolicy({ ...p, create: p.create - 1 });
      const state = { origin: 'new', thread: null, agent: p.agent, limit: p.limit, used: 0, pause: 'creating',
        active: null, anchor: null, creationKey: key, rev: 1 };
      this.#db.prepare('INSERT INTO routes VALUES(?,NULL,?)').run(this.channel, JSON.stringify(state));
      return { state, fresh: true, workspace: p.workspace };
    });
  }
  // Re-check the revision while holding the write lock; never hold it over RPC.
  save(before, next, receipt) {
    const db = this.#db;
    return this.transaction(() => {
      const current = this.state();
      this.guard(next);
      if (current?.rev !== before?.rev) throw new BatonError('changed', 'Channel changed. Retry with the same ID.');
      const route = this.routeOf(next.thread);
      check((!current?.thread || current.thread === next.thread) && (!route || route === this.channel),
        'bound', 'A channel cannot be retargeted or share a thread with another channel.');
      if (receipt) {
        const prior = this.receipt(receipt.id);
        check(!prior || prior.clientId === receipt.clientId, 'id_conflict', 'Request ID is already reserved.');
        db.prepare('INSERT OR REPLACE INTO messages VALUES(?,?,?)').run(this.channel, receipt.id, JSON.stringify(receipt));
        if (receipt.phase === 'queued' && !prior?.queueId && !next.pause && !this.policy().locked) {
          db.prepare('INSERT OR REPLACE INTO wake VALUES(?,?,?)').run(this.channel, receipt.clientId, Date.now() + 120000);
        }
      }
      if (next.pause || !next.active || receipt?.turnId) db.prepare('DELETE FROM wake WHERE name=?').run(this.channel);
      const state = { ...next, rev: (before?.rev || 0) + 1 };
      db.prepare(`INSERT INTO routes VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET thread=excluded.thread,data=excluded.data`)
        .run(this.channel, state.thread, JSON.stringify(state));
      return state;
    });
  }
  takeWake() {
    check(!this.remote, 'forbidden', 'Owner action only.');
    return this.transaction(() => {
      const p = this.policy();
      if (p.locked) return null;
      this.#db.prepare('DELETE FROM wake WHERE expires<=?').run(Date.now());
      const item = this.#db.prepare(`SELECT w.name, w.client, r.data FROM wake w JOIN routes r ON r.name=w.name ORDER BY w.expires LIMIT 1`).get();
      if (!item) return null;
      this.#db.prepare('DELETE FROM wake WHERE name=?').run(item.name);
      const s = parse(item);
      const pending = parse(this.#db.prepare('SELECT data FROM messages WHERE name=? AND id=?').get(item.name, s.active));
      if (pending?.clientId !== item.client) return null;
      if (s.pause || !s.active || (s.origin === 'auto' && p.existing !== 'all')) return null;
      return { channel: item.name, thread: s.thread, client: item.client };
    });
  }
}

