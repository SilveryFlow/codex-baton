#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { connect,publish } from '../src/desktop.mjs';
import { serve } from '../src/stream.mjs';
import { requireThat as check,uuid } from '../src/wire.mjs';

process.umask(0o077);
const [op,arg,...extra]=process.argv.slice(2);
const open=live=>connect(process.env.BATON_V2_EXE,live);
const print=value=>console.log(JSON.stringify(value));
const store=new Store(process.env.BATON_V2_STATE ?? join(homedir(),'.codex-baton-v2'));
try {
  check(!extra.length,'arguments');
  if (op==='relay') {
    check(!arg,'arguments');
    check(!process.env.SSH_CONNECTION,'use_forced_entry');
    await serve(store,open,process.stdin,process.stdout,{cwd:process.env.BATON_V2_PROJECT});
  } else {
    check(!process.env.SSH_CONNECTION && !process.env.SSH_CLIENT,'owner_only');
    if (op==='allow' || op==='revoke') store.allow(arg,op==='allow');
    else if (op==='status' && uuid(arg)) print(store.status(arg) ?? null);
    else if (['question','message'].includes(op) && !arg) {
      let text='';
      process.stdin.setEncoding('utf8');
      for await (const part of process.stdin) { text+=part; check(Buffer.byteLength(text)<=16386); }
      print({event:await publish(store,open,process.env.CODEX_THREAD_ID,op,text.trimEnd())});
    } else check(false,'arguments');
  }
} catch(e) { print({v:2,type:'error',code:e.baton || 'unavailable'}); process.exitCode=1; }
finally { store.close(); }
