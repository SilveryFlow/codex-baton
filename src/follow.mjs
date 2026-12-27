import { watch } from 'node:fs';
import { isAbsolute } from 'node:path';
import { hash } from './store.mjs';
import { body, requireThat as check } from './wire.mjs';

// A duplicate client ID is ambiguous even if only one copy has matching text.
function matchesInput(users,row) {
  const hits=users.filter(i=>i.clientId===row.client);
  const content=hits[0]?.content;
  return hits.length===1 && Array.isArray(content) && content.length===1 &&
    content[0]?.type==='text' && typeof content[0].text==='string' && hash(content[0].text)===row.original;
}

// Only release a final answer for a verified, exclusively peer-authored turn.
export function observe(store,thread,turn) {
  if (!turn.id || turn.itemsView!=='full' || !Array.isArray(turn.items)) return;
  if (turn.completedAt==null || !['completed','failed','interrupted'].includes(turn.status)) return;
  const users=turn.items.filter(i=>i.type==='userMessage');
  const matches=store.pending(thread).filter(r=>matchesInput(users,r));
  if (!matches.length) return;
  const last=turn.items.findLast(i=>i.type==='agentMessage');
  const release=matches.length===users.length && turn.status==='completed' &&
    last?.phase==='final_answer' && !last.moderation && !last.delivery &&
    !last.questions?.length && body(last.text);
  store.publish(thread,release?'answer':turn.status,turn.id,'end:'+turn.id,
    release?last.text:turn.status,matches.map(r=>r.client));
}

export function follow(store,getClient,report) {
  const readers=new Map();
  const running=new Set();
  function stop(thread) {
    const r=readers.get(thread);
    readers.delete(thread);
    r?.watcher?.close();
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
        const rpc=await getClient();
        if (!current()) return;
        if (!r.watcher) {
          const {thread:t}=await rpc.call('thread/read',{threadId:thread,includeTurns:false});
          if (!current()) return;
          check(t.id===thread && typeof t.path==='string' && isAbsolute(t.path));
          r.watcher=watch(t.path,(kind)=>kind==='rename'?fail():refresh());
          r.watcher.on('error',fail);
        }
        while (current() && r.dirty) {
          r.dirty=false;
          const page=await rpc.call('thread/turns/list',{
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
