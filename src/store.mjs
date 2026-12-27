import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { watch, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { body, uuid, requireThat as check } from './wire.mjs';

export const hash = value => createHash('sha256').update(value).digest('hex');
const digest = m => hash(JSON.stringify([m.type,m.thread,m.mode,m.text,m.question]));
const schema = [
  'CREATE TABLE rooms(thread TEXT PRIMARY KEY, enabled INTEGER NOT NULL)',
  'CREATE TABLE outbox(seq INTEGER PRIMARY KEY, event TEXT UNIQUE, thread TEXT, kind TEXT, turn TEXT, source TEXT, digest TEXT, text TEXT, received INTEGER DEFAULT 0, awakened INTEGER DEFAULT 0, cancelled INTEGER DEFAULT 0, UNIQUE(thread,source))',
  'CREATE TABLE inbox(id TEXT PRIMARY KEY, thread TEXT, digest TEXT, question TEXT UNIQUE, state TEXT, target TEXT, client TEXT UNIQUE, original TEXT, watching INTEGER DEFAULT 1)',
  'CREATE TABLE creations(id TEXT PRIMARY KEY, thread TEXT)'
];

// Private to one owner/peer pair. No discovery, import or upgrade of other files.
export class Store {
  #db;
  constructor(dir) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    this.dir = dir;
    this.file = 'events-v2.sqlite';
    const db = this.#db = new DatabaseSync(join(dir,this.file));
    try {
      db.exec('PRAGMA busy_timeout=3500; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
      this.tx(() => {
        const v = db.prepare('PRAGMA user_version').get().user_version;
        if (v === 0 && !db.prepare('PRAGMA application_id').get().application_id &&
            !db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
          for (const sql of schema) db.exec(sql);
          db.exec('PRAGMA application_id=1111577650; PRAGMA user_version=2;');
        }
        check(db.prepare('PRAGMA user_version').get().user_version === 2 &&
          db.prepare('PRAGMA application_id').get().application_id === 1111577650,'wrong_store');
        for (const sql of schema) check(db.prepare('SELECT 1 FROM sqlite_master WHERE sql=?').get(sql),'wrong_store');
      });
    } catch (e) { db.close(); throw e; }
  }
  tx(fn) {
    const db = this.#db;
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  close() { this.#db.close(); }
  // A separate OS-backed SQLite lock is released even on process death.
  exclusive() {
    const lock = new DatabaseSync(join(this.dir,'relay-v2.lock'));
    try { lock.exec('BEGIN EXCLUSIVE'); }
    catch { lock.close(); check(false,'already_connected'); }
    return () => lock.close();
  }
  rooms() {
    return this.#db.prepare('SELECT thread FROM rooms WHERE enabled=1 ORDER BY thread').all().map(r=>r.thread);
  }
  creation(id) {
    const row=this.#db.prepare('SELECT thread FROM creations WHERE id=?').get(id);
    if (row?.thread) this.guard(row.thread);
    return row;
  }
  beginCreate(id) {
    check(this.#db.prepare('INSERT OR IGNORE INTO creations(id) VALUES(?)').run(id).changes,'create_pending');
  }
  created(id,thread) {
    check(uuid(thread),'invalid_thread');
    this.tx(()=>{
      this.#db.prepare('INSERT INTO rooms VALUES(?,1)').run(thread);
      this.#db.prepare('UPDATE creations SET thread=? WHERE id=?').run(thread,id);
    });
  }
  allow(thread,enabled) {
    check(uuid(thread) && typeof enabled === 'boolean');
    this.tx(()=>{
      this.#db.prepare('INSERT OR REPLACE INTO rooms VALUES(?,?)').run(thread,+enabled);
      if (!enabled) {
        this.#db.prepare('UPDATE outbox SET cancelled=1,text=NULL WHERE thread=?').run(thread);
        this.#db.prepare('UPDATE inbox SET watching=0 WHERE thread=?').run(thread);
      }
    });
  }
  guard(thread) {
    check(this.#db.prepare('SELECT enabled FROM rooms WHERE thread=?').get(thread)?.enabled === 1,'not_shared');
  }
  publish(thread,kind,turn,source,text,clients=[]) {
    check(['question','message','answer','failed','interrupted','completed'].includes(kind) && turn && source && body(text));
    return this.tx(() => {
      this.guard(thread);
      const db = this.#db;
      const row = db.prepare('SELECT event,kind,digest,cancelled FROM outbox WHERE thread=? AND source=?').get(thread,source);
      if (row) { check(!row.cancelled && row.kind === kind && row.digest === hash(text),'source_conflict'); return row.event; }
      const event = randomUUID();
      db.prepare('INSERT INTO outbox(event,thread,kind,turn,source,digest,text) VALUES(?,?,?,?,?,?,?)')
        .run(event,thread,kind,turn,source,hash(text),text);
      // One commit: a completed input and its notification cannot diverge.
      if (clients.length) {
        const finish=db.prepare('UPDATE inbox SET watching=0,state=?,target=? WHERE thread=? AND client=? AND watching=1');
        for (const client of clients)
          check(finish.run(kind==='answer'?'completed':kind,turn,thread,client).changes===1,'input_changed');
      }
      return event;
    });
  }
  // One outstanding event per room. A slow consumer cannot block another room.
  heads() {
    return this.#db.prepare('SELECT event,thread,kind,turn,text FROM outbox WHERE seq IN ('+
      'SELECT min(seq) FROM outbox JOIN rooms USING(thread) WHERE enabled=1 AND awakened=0 AND cancelled=0 GROUP BY thread) ORDER BY seq').all();
  }
  received(event) {
    check(this.#db.prepare('UPDATE outbox SET received=1 WHERE event=? AND cancelled=0').run(event).changes,'unknown_event');
  }
  ack(event) {
    check(this.#db.prepare('UPDATE outbox SET awakened=1,text=NULL WHERE event=? AND received=1 AND cancelled=0').run(event).changes,'not_received');
  }
  status(event) {
    return this.#db.prepare('SELECT received,awakened,cancelled,inbox.state AS response FROM outbox LEFT JOIN inbox ON question=event WHERE event=?').get(event);
  }
  receipt(m) {
    this.guard(m.thread);
    const prior = this.#db.prepare('SELECT digest,state FROM inbox WHERE id=?').get(m.id);
    if (!prior) return null;
    check(prior.digest === digest(m),'id_conflict');
    return {state:prior.state};
  }
  reserve(m,client,original) {
    return this.tx(() => {
      const prior = this.receipt(m);
      if (prior) return prior;
      if (m.type === 'reply') {
        const q = this.#db.prepare("SELECT 1 FROM outbox WHERE event=? AND thread=? AND kind='question' AND awakened=1 AND cancelled=0").get(m.question,m.thread);
        check(q,'unknown_question');
        check(!this.#db.prepare('SELECT 1 FROM inbox WHERE question=?').get(m.question),'already_replied');
      }
      this.#db.prepare("INSERT INTO inbox(id,thread,digest,question,state,client,original) VALUES(?,?,?,?,'unconfirmed',?,?)")
        .run(m.id,m.thread,digest(m),m.question ?? null,client,hash(original));
      return null;
    });
  }
  finish(m,state) {
    this.#db.prepare("UPDATE inbox SET state=?,watching=? WHERE id=? AND state='unconfirmed' AND watching=1").run(state,+(state!=='rejected'),m.id);
    return this.receipt(m);
  }
  pending(thread) {
    return this.#db.prepare('SELECT client,original FROM inbox WHERE thread=? AND watching=1').all(thread);
  }
  following() {
    return this.#db.prepare('SELECT DISTINCT thread FROM inbox JOIN rooms USING(thread) WHERE enabled=1 AND watching=1').all().map(r=>r.thread);
  }
  watch(onChange,onError) {
    const w = watch(this.dir,(_,file) => {
      if (!file || file === this.file || file === this.file+'-journal') onChange();
    });
    w.on('error',onError);
    return () => w.close();
  }
}
