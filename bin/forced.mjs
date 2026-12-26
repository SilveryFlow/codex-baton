#!/usr/bin/env node
// Install with a protected owner-authored host.json adjacent to this file.
// The remote party never supplies a path, command argument or project.
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Store } from '../src/store.mjs';
import { serve } from '../src/stream.mjs';
import { connect } from '../src/desktop.mjs';
import { requireThat as check } from '../src/wire.mjs';

process.umask(0o077);
const env=process.env;
check(process.argv.length===2 && env.SSH_ORIGINAL_COMMAND==='baton-v2' &&
  env.SSH_CONNECTION && !env.SSH_TTY,'denied');
const cfg=JSON.parse(readFileSync(new URL('./host.json',import.meta.url),'utf8'));
const [peer,,local]=env.SSH_CONNECTION.split(' ');
check(peer && local && peer===cfg.peer && local===cfg.local && isAbsolute(cfg.exe) &&
  isAbsolute(cfg.home) && isAbsolute(cfg.state),'denied');
env.CODEX_HOME=cfg.home;
const store=new Store(cfg.state);
try { await serve(store,live=>connect(cfg.exe,live),process.stdin,process.stdout,{cwd:cfg.project}); }
finally { store.close(); }
