#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join,isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Wakes,session } from '../src/muse.mjs';
import { requireThat as check } from '../src/wire.mjs';

process.umask(0o077);
const file=process.env.BATON_V2_ADAPTER;
check(file && isAbsolute(file),'missing_adapter');
const adapter=await import(pathToFileURL(file));
for (const fn of ['ready','offline','wake','result']) check(typeof adapter[fn]==='function','missing_callback');
const ledger=new Wakes(join(homedir(),'.codex-baton-v2'));
let stopping=false,child,backoff=1000;
const cancel=new AbortController();
function stop() {
  stopping=true;
  child?.kill();
  cancel.abort();
}
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
try {
  while (!stopping) {
    const started=Date.now();
    child=spawn('ssh',['-T','-o','ClearAllForwardings=yes','-o','BatchMode=yes',
      '-o','StrictHostKeyChecking=yes','codex-baton','baton-v2'],{stdio:['pipe','pipe','inherit'],shell:false});
    child.on('error',()=>child.stdout.destroy());
    child.stdin.on('error',()=>child.stdout.destroy());
    try { await session(child.stdout,child.stdin,ledger,adapter); }
    catch (e) { if (!stopping) console.error(e.baton ?? 'disconnected'); }
    finally { child.kill(); }
    if (Date.now()-started>60000) backoff=1000;
    if (!stopping) await delay(backoff,undefined,{signal:cancel.signal}).catch(()=>{});
    backoff=Math.min(backoff*2,60000);
  }
} finally { ledger.close(); }
