import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { requireThat as check, validate, uuid } from './wire.mjs';

// Local, owner-selected executable only. No startup changes or thread/resume.
export async function connect(exe,{env,cwd}={}) {
  check(typeof exe === 'string' && isAbsolute(exe),'missing_executable');
  const proc = spawn(exe,['app-server','--stdio'],{
    stdio:['pipe','pipe','ignore'],windowsHide:true,shell:false,env,cwd
  });
  const exited=new Promise(resolve=>proc.once('close',resolve));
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
    return {call,exited,close:fail,get closed(){return closed;}};
  } catch { fail(); check(false,'desktop_unavailable'); }
}

// Name the blank thread so it persists, then release the creator. A separate
// reader must see a usable, empty thread before we grant access to it.
export async function create(store,open,getClient,m,cwd) {
  validate(m);
  check(m.type==='create' && typeof cwd==='string' && isAbsolute(cwd),'creation_disabled');
  const prior=store.creation(m.id);
  if (prior) {
    check(prior.thread,'create_unconfirmed');
    return prior.thread;
  }
  const creator=await open();
  let threadId;
  try {
    store.beginCreate(m.id);
    const {thread}=await creator.call('thread/start',{
      cwd,ephemeral:false,historyMode:'paginated',sandbox:'read-only',approvalPolicy:'on-request'
    });
    threadId=thread.id;
    check(uuid(threadId) && !thread.ephemeral && !thread.parentThreadId && !thread.attachedToThreadId);
    await creator.call('thread/name/set',{threadId,name:'[Muse] '+m.id});
    const result=await creator.call('thread/unsubscribe',{threadId});
    check(result.status==='unsubscribed');
  } catch { check(false,'create_unconfirmed'); }
  finally { creator.close(); await creator.exited; }
  try {
    const rpc=await getClient();
    const {thread}=await rpc.call('thread/read',{threadId,includeTurns:false});
    check(thread.id===threadId && !thread.ephemeral && !thread.archived &&
      !thread.parentThreadId && !thread.attachedToThreadId && thread.canAcceptDirectInput!==false);
    for (const method of ['thread/turns/list','thread/queue/list']) {
      const page=await rpc.call(method,{threadId,limit:1});
      check(Array.isArray(page.data) && !page.data.length && !page.nextCursor);
    }
    store.created(m.id,threadId);
    return threadId;
  } catch { check(false,'create_unconfirmed'); }
}

// The only message write to Codex. Reserve first; a lost reply must never replay input.
export async function deliver(store,getClient,m) {
  validate(m);
  check(['send','reply'].includes(m.type));
  const prior=store.receipt(m);
  if (prior) return prior;
  const rpc=await getClient();
  const clientUserMessageId=randomUUID();
  const text=(m.type==='reply'?'[Muse → '+m.question+'] ':'[Muse] ')+m.text;
  const existing=store.reserve(m,clientUserMessageId,text);
  if (existing) return existing;
  store.guard(m.thread);
  let state='unconfirmed';
  try {
    const {queuedSubmission:q}=await rpc.call('thread/queue/add',{
      threadId:m.thread,clientUserMessageId,input:[{type:'text',text,text_elements:[]}]
    });
    if (q?.id && q.clientUserMessageId===clientUserMessageId) state='queued';
  } catch (e) {
    if ([-32600,-32601,-32602].includes(e.code)) state='rejected';
  }
  return store.finish(m,state);
}

// Explicitly addressed visible commentary only; never forward approvals,
// owner-only questions, arbitrary history, or the contents of tool calls.
export async function publish(store,open,thread,kind,expected) {
  store.guard(thread);
  check(['question','message'].includes(kind),'invalid_kind');
  const rpc=await open();
  try {
    const {data:[turn]}=await rpc.call('thread/turns/list',{threadId:thread,itemsView:'full',sortDirection:'desc',limit:1});
    const marker=kind==='question'?'【Codex → Muse · 提问】':'【Codex → Muse】';
    const hits=turn?.items.filter(i=>i.type==='agentMessage' && i.phase==='commentary' &&
      i.text?.trimEnd()===marker+expected) ?? [];
    const [item]=hits;
    // The history client may project an active Desktop turn as interrupted
    // with no end time. This is evidence of a visible source, NOT liveness.
    const projected=turn?.status==='interrupted' && turn.completedAt===null &&
      Number.isFinite(item?.completedAtMs) && turn.itemsView==='full' &&
      !turn.items.some(i=>i.type==='agentMessage' && i.phase==='final_answer');
    check(hits.length===1 && item.id && !item.moderation && !item.delivery &&
      !item.questions?.length && (projected || ['inProgress','completed'].includes(turn.status)) &&
      !turn.items.slice(turn.items.indexOf(item)+1).some(i=>i.type==='userMessage'),'source_required');
    return store.publish(thread,kind,turn.id,turn.id+':'+item.id,expected);
  } finally { rpc.close(); }
}
