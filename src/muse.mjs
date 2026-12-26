import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { frames,write,validate,uuid,body,requireThat as check } from './wire.mjs';

export class Wakes {
  constructor(dir) {
    mkdirSync(dir,{recursive:true,mode:0o700});
    this.db=new DatabaseSync(join(dir,'wakes-v2.sqlite'));
    const sql='CREATE TABLE wakes(event TEXT PRIMARY KEY)';
    try {
      this.db.exec('PRAGMA synchronous=FULL');
      if (!this.db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() &&
          !this.db.prepare('PRAGMA user_version').get().user_version &&
          !this.db.prepare('PRAGMA application_id').get().application_id) {
        this.db.exec('BEGIN; '+sql+'; PRAGMA user_version=2; PRAGMA application_id=1111577651; COMMIT');
      }
      check(this.db.prepare('PRAGMA user_version').get().user_version===2 &&
        this.db.prepare('PRAGMA application_id').get().application_id===1111577651 &&
        this.db.prepare('SELECT 1 FROM sqlite_master WHERE sql=?').get(sql),'wrong_store');
    } catch(e) { this.db.close(); throw e; }
  }
  done(event) { return !!this.db.prepare('SELECT 1 FROM wakes WHERE event=?').get(event); }
  record(event) { this.db.prepare('INSERT INTO wakes VALUES(?)').run(event); }
  close() { this.db.close(); }
}

// The agent adapter must de-duplicate by event, including after a crash between
// successful wake and local commit. Never infer wake from transport receipt.
export async function session(input,output,ledger,adapter) {
  const send=m=>write(output,{v:2,...m});
  const jobs=new Map();
  const waiting=new Map();
  let ready=false,connected=true;
  async function wake(m) {
    await send({type:'received',event:m.event});
    if (!ledger.done(m.event)) {
      const result=await adapter.wake(Object.freeze(m));
      check(result?.event===m.event && result.awakened===true,'not_awake');
      ledger.record(m.event);
    }
    if (connected) await send({type:'ack',event:m.event});
  }
  const submit=m=>{
    check(ready && connected,'offline');
    validate(m);
    check(['rooms','send','reply','create'].includes(m.type),'invalid_operation');
    if (m.type==='reply' && jobs.has(m.question)) {
      check(!waiting.has(m.question),'already_replied');
      waiting.set(m.question,{...m});
      return Promise.resolve();
    }
    return write(output,m);
  };
  try {
    await send({type:'subscribe'});
    for await (const packet of frames(input)) {
      check(packet?.v===2,'v2_required');
      if (packet.type==='ready') {
        check(!ready,'duplicate_ready');
        ready=true;
        adapter.ready(submit);
        continue;
      }
      check(ready,'not_ready');
      if (packet.type==='event') {
        const {event,thread,kind,turn,text}=packet;
        check(uuid(event) && uuid(thread) && body(text) && typeof turn==='string' && turn.length>0 &&
          Object.keys(packet).length===7 && ['question','message','answer','completed','failed','interrupted'].includes(kind));
        check(!jobs.has(event),'duplicate');
        const job=wake(packet).then(async()=>{
          const reply=waiting.get(event);
          waiting.delete(event);
          jobs.delete(event);
          if (reply && connected) await write(output,reply);
        }).catch(()=>input.destroy(Error('wake_failed')));
        jobs.set(event,job);
      } else {
        check(['awakened','rooms','created','receipt','error','watch_error'].includes(packet.type));
        adapter.result(packet);
      }
    }
  } finally {
    connected=false;
    await Promise.allSettled(jobs.values());
    if (ready) adapter.offline();
  }
}
