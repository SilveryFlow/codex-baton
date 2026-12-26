import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { requireThat as check, validate } from './wire.mjs';

// Local, owner-selected executable only. No startup changes or thread/resume.
// A standalone history client is never a steering authority.
export async function connect(exe,live) {
  check(typeof exe === 'string' && isAbsolute(exe),'missing_executable');
  const proc = spawn(exe,['app-server',live?'proxy':'--stdio'],{
    stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false
  });
  let seq=0, closed=false;
  const pending = new Map();
  const fail = () => {
    if (closed) return;
    closed=true;
    for (const reject of pending.values()) reject(Error('closed'));
    pending.clear();
    proc.stdin.destroy();
    proc.kill();
  };
  proc.on('error',fail).on('close',fail);
  proc.stdin.on('error',fail);
  const lines = createInterface({input:proc.stdout,crlfDelay:Infinity});
  const send = obj => proc.stdin.write(JSON.stringify(obj)+'\n');
  const callbacks = new Map();
  lines.on('error',fail).on('line',line => {
    try {
      const m=JSON.parse(line);
      if (m.method) {
        if (m.id !== undefined) send({id:m.id,error:{code:-32601,message:'Unsupported'}});
        return;
      }
      callbacks.get(m.id)?.(m);
    } catch { fail(); }
  });
  async function call(method,params) {
    const id=++seq;
    check(!closed,'disconnected');
    const deadline=setTimeout(fail,10000);
    try {
      return await new Promise((resolve,reject)=>{
        pending.set(id,reject);
        callbacks.set(id,m => m.error || !m.result
          ? reject(Object.assign(Error('rpc'),{code:m.error?.code})) : resolve(m.result));
        send({id,method,params});
      });
    } finally { clearTimeout(deadline); callbacks.delete(id); pending.delete(id); }
  }
  try {
    await call('initialize',{clientInfo:{name:'baton_v2',version:'2.0.0'},capabilities:{experimentalApi:true}});
    send({method:'initialized',params:{}});
    return {call,close:fail};
  } catch { fail(); check(false,live?'steer_unavailable':'desktop_unavailable'); }
}

async function active(rpc,threadId) {
  let cursor=null;
  for (let n=0;n<64;n++) {
    const page=await rpc.call('thread/loaded/list',{cursor,limit:100});
    if (page.data.includes(threadId)) {
      const {data:[turn]}=await rpc.call('thread/turns/list',{threadId,itemsView:'full',sortDirection:'desc',limit:1});
      if (turn?.status==='inProgress' && turn.completedAt==null && turn.id) return turn.id;
      break;
    }
    if (!page.nextCursor) break;
    cursor=page.nextCursor;
  }
  check(false,'steer_unavailable');
}

export async function create(store,open,m,cwd) {
  validate(m);
  check(m.type==='create' && typeof cwd==='string' && isAbsolute(cwd),'creation_disabled');
  const prior=store.creation(m.id);
  if (prior) {
    check(prior.thread,'create_unconfirmed');
    return prior.thread;
  }
  const rpc=await open(true);
  try {
    store.beginCreate(m.id);
    try {
      const {thread}=await rpc.call('thread/start',{cwd,ephemeral:false,sandbox:'read-only'});
      store.created(m.id,thread.id);
      return thread.id;
    } catch { check(false,'create_unconfirmed'); }
  } finally { rpc.close(); }
}

export async function deliver(store,open,m) {
  validate(m);
  check(['send','reply'].includes(m.type));
  const prior=store.receipt(m);
  if (prior) return prior;
  const live=m.mode==='steer';
  const rpc=await open(live);
  try {
    const threadId=m.thread;
    const target=live ? await active(rpc,threadId) : null;
    const clientUserMessageId=randomUUID();
    const label=m.type==='reply'?'[Muse → '+m.question+'] ':'[Muse] ';
    const existing=store.reserve(m,target,clientUserMessageId,label+m.text);
    if (existing) return existing;
    const input=[{type:'text',text:label+m.text}];
    const params={threadId,clientUserMessageId,input};
    let state='unconfirmed';
    try {
      store.guard(threadId);
      if (live) {
        const result=await rpc.call('turn/steer',{...params,expectedTurnId:target});
        if (result.turnId===target) state='steered';
      } else {
        const {queuedSubmission:q}=await rpc.call('thread/queue/add',params);
        if (q?.id && q.clientUserMessageId===clientUserMessageId) state='queued';
      }
    } catch (e) {
      if ([-32600,-32601,-32602].includes(e.code)) state='rejected';
      // An ambiguous transport error is never grounds for a retry.
    }
    return store.finish(m,state);
  } finally { rpc.close(); }
}

// Explicitly addressed visible commentary only; never forward approvals,
// owner-only questions, arbitrary history, or the contents of tool calls.
export async function publish(store,open,thread,kind,expected) {
  store.guard(thread);
  check(['question','message'].includes(kind),'invalid_kind');
  const rpc=await open(false);
  try {
    const {data:[turn]}=await rpc.call('thread/turns/list',{threadId:thread,itemsView:'full',sortDirection:'desc',limit:1});
    const marker=kind==='question'?'【Codex → Muse · 提问】':'【Codex → Muse】';
    const hits=turn?.items.filter(i=>i.type==='agentMessage' && i.phase==='commentary' &&
      i.text?.trimEnd()===marker+expected) ?? [];
    const [item]=hits;
    check(hits.length===1 && item.id && !item.moderation && !item.delivery &&
      !item.questions?.length && ['inProgress','completed'].includes(turn.status),'source_required');
    return store.publish(thread,kind,turn.id,turn.id+':'+item.id,expected);
  } finally { rpc.close(); }
}
