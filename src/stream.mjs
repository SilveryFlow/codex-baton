import { frames, validate, write, requireThat as check } from './wire.mjs';
import { deliver,create } from './desktop.mjs';
import { follow } from './follow.mjs';

// One authenticated duplex transport, no refresh requests or idle ticks.
export async function serve(store,open,input,output,cwd) {
  let stop, release, pumping, dirty=false, ended=false;
  const lanes=new Map();
  let count=0;
  const sent=new Map();
  const send=m=>write(output,{v:2,...m});
  const fail=()=>input.destroy();
  // A single lazy stdio client per subscription. All rooms share the same RPC.
  let client;
  async function getClient() {
    const previous=client;
    if (previous && (await previous).closed && client===previous) client=null;
    const pending=client ??= open();
    try {
      const rpc=await pending;
      if (!rpc.closed) return rpc;
      if (client===pending) client=null;
      check(false,'disconnected');
    } catch(e) {
      if (client===pending) client=null;
      throw e;
    }
  }
  const watcher=follow(store,getClient,thread=>{
    if (!ended) send({type:'watch_error',thread}).catch(fail);
  });
  async function handle(m) {
    if (ended) return;
    try {
      if (m.type==='create') {
        const thread=await create(store,open,getClient,m,cwd);
        return await send({type:'created',id:m.id,thread});
      }
      const r=await deliver(store,getClient,m);
      await send({type:'receipt',id:m.id,...r});
      if (!ended) watcher.sync(m.thread);
    } catch(e) { await send({type:'error',id:m.id,code:e.baton || 'unavailable'}); }
  }
  function dispatch(m) {
    check(count<64,'busy');
    count++;
    const lane=m.thread ?? 'create';
    const work=(lanes.get(lane) ?? Promise.resolve()).then(()=>handle(m)).catch(fail).finally(()=>{
      count--;
      if (lanes.get(lane)===work) lanes.delete(lane);
    });
    lanes.set(lane,work);
  }
  const pump=()=>{
    dirty=true;
    if (pumping || ended) return;
    pumping=(async()=>{
      while (dirty && !ended) {
        dirty=false;
        watcher.sync();
        const heads=store.heads();
        const active=new Set(heads.map(h=>h.event));
        for (const key of sent.keys()) if (!active.has(key)) sent.delete(key);
        for (const row of heads) {
          if (ended || sent.has(row.event)) continue;
          store.guard(row.thread);
          sent.set(row.event,true);
          await send({type:'event',...row});
        }
      }
    })().catch(fail).finally(()=>{pumping=null; if (dirty && !ended) pump();});
  };
  try {
    for await (const raw of frames(input)) {
      const m=validate(raw);
      check(stop || m.type==='subscribe','subscribe_required');
      if (m.type==='subscribe') {
        check(!stop,'already_subscribed');
        release=store.exclusive();
        stop=store.watch(pump,fail);
        await send({type:'ready'});
        pump();
      } else if (m.type==='rooms') {
        await send({type:'rooms',id:m.id,threads:store.rooms()});
      } else if (m.type==='received') {
        check(sent.has(m.event),'unexpected_receipt');
        store.received(m.event);
      } else if (m.type==='ack') {
        check(sent.has(m.event),'unexpected_ack');
        store.ack(m.event);
        sent.delete(m.event);
        await send({type:'awakened',event:m.event});
        pump();
      } else dispatch(m);
    }
  } catch(e) {
    if (!output.destroyed) await send({type:'error',code:e.baton || 'stream_closed'});
  } finally {
    ended=true;
    stop?.();
    await Promise.allSettled(lanes.values());
    try {
      await watcher.close();
      await pumping;
    } finally {
      try { (await client)?.close(); } finally { release?.(); }
    }
  }
}
