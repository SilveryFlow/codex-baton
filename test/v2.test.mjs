import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync,rmSync,writeFileSync,appendFileSync,readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { validate,frames,write } from '../src/wire.mjs';
import { deliver,publish,create } from '../src/desktop.mjs';
import { serve } from '../src/stream.mjs';
import { session,Wakes } from '../src/muse.mjs';
import { observe,follow } from '../src/follow.mjs';

const a=randomUUID(), b=randomUUID(), turn=randomUUID();
const msg={v:2,type:'send',id:'m1',thread:a,text:'白野原文',mode:'steer'};
const hello={v:2,type:'subscribe'};
const original='[Muse] '+msg.text;
function dir(t,close) {
  const d=mkdtempSync(join(tmpdir(),'baton-v2-test-'));
  t.after(()=>{close?.();rmSync(d,{recursive:true,force:true});});
  return d;
}
function setup(t) {
  const db=new Store(dir(t,()=>db.close()));
  db.allow(a,true); db.allow(b,true);
  return db;
}
const rpc=call=>async()=>({call,close(){}});
function stub(method,p) {
  if (method==='thread/loaded/list') return {data:[a,b]};
  if (method==='thread/turns/list') return {data:[{status:'inProgress',id:turn}]};
  if (method==='thread/queue/add') return {queuedSubmission:{id:'q',...p}};
  if (method==='turn/steer') return {turnId:turn};
  throw Error(method);
}
function pipe(db,open=rpc(stub)) {
  const input=new PassThrough(),output=new PassThrough();
  const job=serve(db,open,input,output);
  const iter=frames(output);
  return {send:m=>write(input,m),read:async()=>(await iter.next()).value,
    async end(){input.end(); await job; output.end();}};
}
test('strict frames: no negotiation, implicit queue, old channel, extra fields or management',async()=>{
  for (const bad of [{...msg,v:1},{type:'ask'}, {...msg,type:'ask'}, {...msg,mode:undefined},
    {...msg,channel:'default'},{...msg,mode:'auto'},{...msg,type:'approve'}, {...msg,type:'constructor'},
    {v:2,type:'create',id:'x',cwd:'x'}, {...msg,text:'   '}]) assert.throws(()=>validate(bad));
  for (const bad of [Buffer.from('{}'),Buffer.from([255,10]),Buffer.alloc(131073)]) {
    const stream=new PassThrough(); stream.end(bad);
    await assert.rejects(frames(stream).next());
  }
});
test('foreign databases are never upgraded or adopted',t=>{
  for (const [file,Cls] of [['events-v2.sqlite',Store],['wakes-v2.sqlite',Wakes]]) {
    const d=dir(t), path=join(d,file), other=new DatabaseSync(path);
    other.exec('CREATE TABLE old(data TEXT); PRAGMA user_version=1');
    other.close();
    const bytes=readFileSync(path);
    assert.throws(()=>new Cls(d),/wrong_store/);
    assert.deepEqual(readFileSync(path),bytes);
  }
});
test('exclusive relay; first packet must subscribe',async t=>{
  const db=setup(t), one=pipe(db),two=pipe(db),three=pipe(db);
  await one.send(hello); assert.equal((await one.read()).type,'ready');
  await two.send(hello); assert.equal((await two.read()).code,'already_connected');
  await three.send(msg); assert.equal((await three.read()).code,'subscribe_required');
  await Promise.all([one.end(),two.end(),three.end()]);
});
test('steer pins native turn, preserves text, de-duplicates concurrent requests',async t=>{
  const db=setup(t), calls=[];
  const open=rpc((k,p)=>{if(k==='turn/steer') calls.push(p); return stub(k,p);});
  await Promise.all([deliver(db,open,msg),deliver(db,open,msg)]);
  assert.equal(calls.length,1);
  assert.equal(calls[0].expectedTurnId,turn);
  assert.equal(calls[0].input[0].text,original);
  assert.deepEqual(db.receipt(msg),{state:'steered',target:turn});
  await assert.rejects(deliver(db,open,{...msg,text:'other'}),/id_conflict/);
});
test('no live target or rejected / indeterminate steer never enqueues or repeats',async t=>{
  const db=setup(t);
  await assert.rejects(deliver(db,rpc(()=>({data:[]})),msg),/steer_unavailable/);
  for (const state of ['unconfirmed','rejected']) {
    const m={...msg,id:state}, writes=[];
    const open=rpc((k,p)=>{
      if (['turn/steer','thread/queue/add'].includes(k)) {
        writes.push(k);
        throw Object.assign(Error(),{code:state==='rejected'?-32600:undefined});
      }
      return stub(k,p);
    });
    assert.equal((await deliver(db,open,m)).state,state);
    assert.equal((await deliver(db,open,m)).state,state);
    assert.deepEqual(writes,['turn/steer']);
  }
});
test('queue explicit only; not an answer',async t=>{
  const db=setup(t);
  const got=await deliver(db,rpc(stub),{...msg,mode:'queue'});
  assert.deepEqual(got,{target:null,state:'queued'});
});
test('create only within configured project, one creation per ID',async t=>{
  const db=setup(t), thread=randomUUID(), request={v:2,type:'create',id:'create1'};
  const calls=[];
  const open=rpc((method,p)=>{calls.push([method,p]); return {thread:{id:thread}};});
  await assert.rejects(create(db,open,request),/creation_disabled/);
  for(let i=0;i<2;i++) assert.equal(await create(db,open,request,db.dir),thread);
  assert.deepEqual(calls,[['thread/start',{cwd:db.dir,ephemeral:false,sandbox:'read-only'}]]);
  assert(db.rooms().includes(thread));
});
test('visible exact addressed question only; receipt, wake and answer independent',async t=>{
  const db=setup(t);
  const item={id:'q',type:'agentMessage',text:'【Codex → Muse · 提问】在吗？',phase:'commentary'};
  const open=rpc(()=>({data:[{id:turn,status:'inProgress',items:[item]}]}));
  await assert.rejects(publish(db,open,a,'question','在吗'),/source_required/);
  const q=await publish(db,open,a,'question','在吗？');
  assert.throws(()=>db.ack(q),/not_received/);
  db.received(q);
  const reply={...msg,type:'reply',question:q};
  await assert.rejects(deliver(db,rpc(stub),reply),/unknown_question/);
  db.ack(q);
  assert.equal(db.status(q).response,null);
  assert.equal(await publish(db,open,a,'question','在吗？'),q);
  await assert.rejects(deliver(db,rpc(stub),{...reply,thread:b}),/unknown_question/);
  const changed=rpc((k,p)=>k==='thread/turns/list'?{data:[{id:'changed',status:'inProgress'}]}:stub(k,p));
  await assert.rejects(deliver(db,changed,reply),/turn_changed/);
  await deliver(db,rpc(stub),reply);
  assert.equal(db.status(q).response,'steered');
  await assert.rejects(deliver(db,rpc(stub),{...reply,id:'another'}),/already_replied/);
});
test('revocation cancels backlog even after re-grant',async t=>{
  const db=setup(t);
  const event=db.publish(a,'question',turn,'q','hello');
  db.allow(a,false);
  await assert.rejects(deliver(db,rpc(stub),msg),/not_shared/);
  db.allow(a,true);
  assert.equal(db.status(event).cancelled,1);
  assert.deepEqual(db.heads(),[]);
});
test('event replay after disconnect; other rooms do not wait for ACK', {timeout:5000}, async t=>{
  const db=setup(t);
  const one=pipe(db);
  await one.send(hello);await one.read();
  const first=db.publish(a,'message',turn,'1','first');
  assert.equal((await one.read()).event,first);
  await one.end();
  const second=db.publish(a,'message',turn,'2','second');
  const other=db.publish(b,'message',turn,'3','other');
  const two=pipe(db);
  await two.send(hello);await two.read();
  assert.equal((await two.read()).event,first);
  assert.equal((await two.read()).event,other);
  await two.send({v:2,type:'received',event:first});
  await two.send({v:2,type:'ack',event:first});
  assert.equal((await two.read()).type,'awakened');
  assert.equal((await two.read()).event,second);
  await two.end();
});
test('slow RPC does not block another thread', {timeout:5000},async t=>{
  const db=setup(t);
  let release;
  const gate=new Promise(resolve=>release=resolve);
  const s=pipe(db,rpc(async(k,p)=>{
    if (p.threadId===a) await gate;
    return {data:[]};
  }));
  await s.send(hello); await s.read();
  await s.send({...msg,mode:'queue'});
  await s.send({...msg,thread:b,id:'fast'});
  assert.equal((await s.read()).id,'fast');
  release();await s.end();
});
function terminal(clientId) {
  return {id:turn,itemsView:'full',status:'completed',completedAt:1,items:[
    {type:'userMessage',clientId,content:[{type:'text',text:original}]},
    {type:'agentMessage',phase:'final_answer',text:'answer text'}
  ]};
}
test('mixed turns, failed and interrupted turns never disclose text; no completion without proof',t=>{
  for (const status of ['completed','failed','interrupted']) {
    const db=setup(t), client=randomUUID();
    db.reserve(msg,turn,client,original);
    observe(db,a,terminal('unknown'));
    observe(db,a,{...terminal(client),completedAt:null,status:'interrupted'});
    assert.deepEqual(db.heads(),[]);
    const native=terminal(client);native.status=status;
    native.items.unshift({type:'userMessage',clientId:'owner'});
    observe(db,a,native);
    assert.equal(db.heads()[0].text,status);
  }
});
test('file notification drives RPC, no idle refresh, answer is verified once', {timeout:5000},async t=>{
  const db=setup(t), client=randomUUID(), path=join(db.dir,'native');
  writeFileSync(path,'');
  db.reserve(msg,turn,client,original);
  let reads=0, changed=false, started, done;
  const first=new Promise(r=>started=r), last=new Promise(r=>done=r);
  const sub=follow(db,rpc(k=>{
    if(k==='thread/read') return {thread:{path,id:a}};
    reads++;
    if(changed) done(); else started();
    return {data:changed?[terminal(client)]:[]};
  }),()=>assert.fail('watch error'));
  try {
    sub.sync();
    await first;
    await wait(1150);
    assert.equal(reads,1);
    changed=true; appendFileSync(path,'change');
    await last; await wait(20);
    assert.equal(db.heads()[0].text,'answer text');
    assert.deepEqual(db.following(),[]);
  } finally { await sub.close(); }
});
test('cloud commits wake once before ack; persisted replay skips duplicate wake', {timeout:5000},async t=>{
  const d=dir(t),event=randomUUID();
  let count=0;
  for (let i=0;i<2;i++) {
    const ledger=new Wakes(d);
    const input=new PassThrough(), output=new PassThrough(),iter=frames(output);
    const job=session(input,output,ledger,{ready(){},offline(){},async wake(e){
      count++;return {event:e.event,awakened:true};
    }});
    await iter.next();
    await write(input,{v:2,type:'ready'});
    await write(input,{v:2,type:'event',event,thread:a,kind:'question',turn,text:'hi'});
    assert.equal((await iter.next()).value.type,'received');
    assert.equal((await iter.next()).value.type,'ack');
    input.end(); await job;ledger.close();
  }
  assert.equal(count,1);
});
test('cloud receipt alone cannot acknowledge a failed wake', {timeout:5000},async t=>{
  const ledger=new Wakes(dir(t,()=>ledger.close())),event=randomUUID(),input=new PassThrough(),output=new PassThrough();
  const job=session(input,output,ledger,{ready(){},offline(){},async wake(){return {awakened:false};}});
  await write(input,{v:2,type:'ready'});
  await write(input,{v:2,type:'event',event,thread:a,kind:'message',turn,text:'hi'});
  await assert.rejects(job,/wake_failed/);
  assert.equal(ledger.done(event),false);
  assert(!output.read().toString().includes('"ack"'));
});
test('duplex: immediate Muse answer follows wake, with native turn correlation', {timeout:5000},async t=>{
  const db=setup(t), ledger=new Wakes(dir(t,()=>ledger.close()));
  const up=new PassThrough(),down=new PassThrough();
  const question=db.publish(a,'question',turn,'source','在吗？');
  let submit,finish;
  const result=new Promise(r=>finish=r);
  const host=serve(db,rpc(stub),up,down);
  const cloud=session(down,up,ledger,{
    ready(fn){submit=fn;},offline(){},
    async wake(e){
      await submit({...msg,type:'reply',question:e.event});
      return {event:e.event,awakened:true};
    },
    result(m){if(m.id===msg.id) finish(m);}
  });
  try {
    const r=await result;
    assert.equal(r.target,turn);
    assert.equal(r.state,'steered');
    assert.deepEqual({...db.status(question)},{received:1,awakened:1,cancelled:0,response:'steered'});
  } finally {up.end();await host;down.end();await cloud;}
});
