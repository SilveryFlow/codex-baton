import { watch } from 'node:fs';
import { isAbsolute } from 'node:path';
import { hash } from './store.mjs';
import { body, requireThat as check } from './wire.mjs';

// No transcript reader. Only native, terminal turns with a matching client ID
// and identical input can produce a completion. Mixed turns are status-only.
export function observe(store,thread,turn) {
  if (!turn.id || turn.completedAt == null || turn.itemsView !== 'full' ||
      !['completed','failed','interrupted'].includes(turn.status)) return;
  const users=turn.items.filter(i=>i.type==='userMessage');
  const pending=store.pending(thread);
  const matches=users.filter(i=>pending.some(r=>r.client===i.clientId &&
    (!r.target || r.target===turn.id) && i.content?.length===1 &&
    i.content[0].type==='text' && hash(i.content[0].text)===r.original));
  if (!matches.length) return;
  const last=turn.items.findLast(i=>i.type==='agentMessage');
  const release=matches.length===users.length && turn.status==='completed' &&
    last?.phase==='final_answer' && !last.moderation && !last.delivery &&
    !last.questions?.length && body(last.text);
  store.publish(thread,release?'answer':turn.status,turn.id,'end:'+turn.id,
    release?last.text:turn.status);
  store.complete(thread,matches.map(i=>i.clientId),turn.status);
}

export function follow(store,open,report) {
  const readers=new Map();
  const running=new Set();
  function stop(thread) {
    const r=readers.get(thread);
    readers.delete(thread);
    r?.watcher?.close();
    r?.rpc?.close();
  }
  function start(thread) {
    const r={};
    readers.set(thread,r);
    const current=()=>readers.get(thread)===r;
    const fail=()=>{
      if (!current()) return;
      stop(thread);
      // Remain dormant until a new subscription or a new submission.
      readers.set(thread,{failed:true});
      report(thread);
    };
    function refresh() {
      if (!current()) return;
      r.dirty=true;
      if (r.busy) return;
      r.busy=true;
      const run=async()=>{
        if (!r.rpc) {
          const rpc=await open(false);
          if (!current()) { rpc.close(); return; }
          r.rpc=rpc;
          const {thread:t}=await rpc.call('thread/read',{threadId:thread,includeTurns:false});
          if (!current()) return;
          check(t.id===thread && typeof t.path==='string' && isAbsolute(t.path));
          r.watcher=watch(t.path,(kind)=>kind==='rename'?fail():refresh());
          r.watcher.on('error',fail);
        }
        while (current() && r.dirty) {
          r.dirty=false;
          const page=await r.rpc.call('thread/turns/list',{
            threadId:thread,itemsView:'full',sortDirection:'desc',limit:12,deferImages:true
          });
          if (!current()) return;
          store.guard(thread);
          for (const turn of page.data.reverse()) observe(store,thread,turn);
          if (!store.pending(thread).length) stop(thread);
        }
      };
      const job=run().catch(fail).finally(()=>{
        running.delete(job);
        r.busy=false;
        if (current() && r.dirty) refresh();
      });
      running.add(job);
    }
    refresh();
  }
  return {
    sync(retry) {
      const threads=new Set(store.following());
      for (const [thread,r] of readers) {
        if (!threads.has(thread) || (r.failed && retry===thread)) stop(thread);
      }
      for (const thread of threads) if (!readers.has(thread)) start(thread);
    },
    async close() {
      for (const thread of readers.keys()) stop(thread);
      await Promise.allSettled(running);
    }
  };
}
