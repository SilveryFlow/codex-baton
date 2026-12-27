// Real Codex protocol and native persistence; isolated home, loopback model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { connect } from '../src/desktop.mjs';
import { serve } from '../src/stream.mjs';
import { frames, write } from '../src/wire.mjs';
import { Store } from '../src/store.mjs';

const exe=process.env.BATON_V2_EXE;
test('real app-server: independent owner, queue, verified answer and release',
  {skip:!exe,timeout:45000},async t=>{
  const base=realpathSync(tmpdir());
  const dir=mkdtempSync(join(base,'baton-native-'));
  const db=new Store(join(dir,'baton'));
  const start=Promise.withResolvers(), release=Promise.withResolvers();
  const mixed=Promise.withResolvers(), proceed=Promise.withResolvers();
  const requests=[];
  const http=createServer(async(req,res)=>{
    if (req.method!=='POST'||!req.url.startsWith('/v1/responses')) {
      res.writeHead(404).end();return;
    }
    let data='';
    for await(const chunk of req) data+=chunk;
    const n=requests.push(data);
    if (n===1) {start.resolve();await release.promise;}
    if (n===3) {mixed.resolve();await proceed.promise;}
    const id='resp_'+n;
    const events=[
      {type:'response.created',response:{id}},
      {type:'response.output_item.done',item:{id:'msg_'+n,type:'message',role:'assistant',
        phase:'final_answer',content:[{type:'output_text',text:'offline '+n}]}},
      {type:'response.completed',response:{id,status:'completed'}}
    ];
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''));
  });
  const input=new PassThrough(),output=new PassThrough(),iter=frames(output);
  let owner,host;
  t.after(async()=>{
    release.resolve(); proceed.resolve();
    input.end();await host;output.end();
    owner?.close(); await owner?.exited;
    http.close();http.closeAllConnections();db.close();
    if (dirname(dir)===base && dir.startsWith(join(base,'baton-native-')))
      rmSync(dir,{recursive:true,maxRetries:12,retryDelay:100});
  });
  http.listen(0,'127.0.0.1');await once(http,'listening');
  const env={CODEX_HOME:dir,NO_PROXY:'127.0.0.1,localhost'};
  for (const key of ['PATH','PATHEXT','SystemRoot','WINDIR','TEMP','TMP','COMSPEC','HOME','USERPROFILE','LOCALAPPDATA','APPDATA'])
    if (process.env[key]) env[key]=process.env[key];
  writeFileSync(join(dir,'config.toml'),[
    'model_provider = "fixture"','model = "gpt-5.4"','[analytics]','enabled = false',
    '[model_providers.fixture]','name = "Offline fixture"',
    'base_url = "http://127.0.0.1:'+http.address().port+'/v1"',
    'wire_api = "responses"','request_max_retries = 0','stream_max_retries = 0',
    'supports_websockets = false'
  ].join('\n'));
  const open=()=>connect(exe,{env,cwd:dir});
  owner=await open();
  const {thread:room}=await owner.call('thread/start',{
    cwd:dir,modelProvider:'fixture',model:'gpt-5.4',sandbox:'read-only',
    approvalPolicy:'on-request',ephemeral:false
  });
  assert.equal(room.modelProvider,'fixture');
  const thread=room.id;
  db.allow(thread,true);
  const {turn:initial}=await owner.call('turn/start',{
    threadId:thread,input:[{type:'text',text:'Isolated owner input'}]
  });
  async function until(p,label) {
    let timer;
    try {return await Promise.race([p,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Error('Timeout: '+label)),12000);
    })]);} finally {clearTimeout(timer);}
  }
  await until(start.promise,'fixture owner turn');
  host=serve(db,open,input,output,dir);
  const read=async label=>(await until(iter.next(),label)).value;
  async function send(packet) {
    await write(input,packet);
    return read(packet.type);
  }
  assert.equal((await send({v:2,type:'subscribe'})).type,'ready');
  const first={v:2,type:'send',thread,id:'first',text:'queue 原文 42',mode:'queue'};
  const receipt=await send(first);
  assert.equal(receipt.state,'queued',JSON.stringify(receipt));
  assert.deepEqual(await send(first),receipt);
  const [pending]=db.pending(thread);
  const queued=await owner.call('thread/queue/list',{threadId:thread});
  assert.equal(queued.data.length,1);
  assert.equal(queued.data[0].clientUserMessageId,pending.client);
  assert.equal(queued.data[0].input[0].text,'[Muse] '+first.text);
  release.resolve();
  const answer=await read('answer');
  assert.equal(answer.kind,'answer',JSON.stringify(answer));
  assert.equal(answer.text,'offline 2');
  const {data:turns}=await owner.call('thread/turns/list',{
    threadId:thread,itemsView:'full',sortDirection:'desc',limit:3
  });
  assert.equal(turns.length,2);
  assert.equal(turns[1].id,initial.id);
  assert.equal(turns[0].id,answer.turn);
  const users=turns[0].items.filter(i=>i.type==='userMessage');
  assert.equal(users.length,1);
  assert.equal(users[0].clientId,pending.client);
  assert.equal(users[0].content[0].text,'[Muse] '+first.text);
  assert.equal(requests.length,2);
  assert.ok(requests[1].includes(first.text));
  await write(input,{v:2,type:'received',event:answer.event});
  const ack=await send({v:2,type:'ack',event:answer.event});
  assert.equal(ack.type,'awakened');
  assert.equal(db.status(answer.event).awakened,1);
  assert.equal((await send(first)).state,'completed');
  assert.deepEqual(db.pending(thread),[]);
  t.diagnostic('owner and relay independent; one native queued input, next turn and verified answer');
  // Regression only: persist an empty room and verify it from an unrelated client.
  const create={v:2,type:'create',id:'empty-room'};
  const result=await send(create);
  assert.equal(result.type,'created',JSON.stringify(result));
  assert.deepEqual(await send(create),result);
  const {thread:blank}=await owner.call('thread/read',{threadId:result.thread,includeTurns:false});
  assert.equal(blank.id,result.thread);
  assert.notEqual(blank.id,thread);
  assert.equal(blank.name,'[Muse] '+create.id);
  assert.equal(requests.length,2);
  t.diagnostic('blank room persisted after creator exit; repeated ID did not create a duplicate');
  // The actual owner can intervene in a live peer turn. No owner text or
  // final answer from that mixed turn may be released to the peer.
  const second={...first,id:'second',text:'mixed turn'};
  assert.equal((await send(second)).state,'queued');
  await until(mixed.promise,'fixture peer turn');
  const {data:[active]}=await owner.call('thread/turns/list',{
    threadId:thread,itemsView:'full',sortDirection:'desc',limit:1
  });
  assert.equal(active.status,'inProgress');
  const privateText='owner-only marker';
  await owner.call('turn/steer',{
    threadId:thread,expectedTurnId:active.id,
    input:[{type:'text',text:privateText,text_elements:[]}]
  });
  proceed.resolve();
  const status=await read('mixed completion');
  assert.equal(status.turn,active.id);
  assert.equal(status.kind,'completed');
  assert.equal(status.text,'completed');
  const {data:[done]}=await owner.call('thread/turns/list',{
    threadId:thread,itemsView:'full',sortDirection:'desc',limit:1
  });
  assert.equal(done.id,active.id);
  assert.deepEqual(done.items.filter(i=>i.type==='userMessage').map(i=>i.content[0].text),
    ['[Muse] '+second.text,privateText]);
  await write(input,{v:2,type:'received',event:status.event});
  assert.equal((await send({v:2,type:'ack',event:status.event})).type,'awakened');
  assert.equal((await send(second)).state,'completed');
  assert.ok((await send({v:2,type:'rooms',id:'check'})).threads.includes(thread));
  db.allow(thread,false);
  assert.equal((await send({...first,id:'denied'})).code,'not_shared');
  assert.deepEqual((await owner.call('thread/queue/list',{threadId:thread})).data,[]);
  t.diagnostic('owner intervened in peer turn; status only, still shared until explicit revocation');
});
