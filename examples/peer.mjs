#!/usr/bin/env node
// Standalone SSH peer. Put messages on stdin, not in remote shell arguments.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

function usage() {
  console.error(`peer.mjs id | channels | threads [--search NAME] [--limit N] [--cursor TOKEN]
peer.mjs status | send ID | ask ID | read ID | wait ID   [--channel NAME_OR_UUID]
peer.mjs new ID --channel FRESH_NAME [--title TITLE]
For send/ask/new put text on stdin. For ask/wait/new use --timeout SECONDS.
Set BATON_SSH to a trusted host alias. Keep the same channel and ID across retries.`);
  process.exit(2);
}
let options;
try {
  options = parseArgs({ allowPositionals: true, options: Object.fromEntries(
    ['channel','timeout','title','search','limit','cursor'].map(name => [name, { type: 'string' }])) });
} catch { usage(); }
const { values, positionals: [op, id, seconds, ...extra] } = options;
if (op === 'id') { console.log(randomUUID()); process.exit(0); }
const alias = process.env.BATON_SSH || 'codex-baton';
const waits = ['ask','wait','new'].includes(op);
const meta = ['channels','threads','status'].includes(op);
if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(alias) || (!meta && !['send','ask','read','wait','new'].includes(op)) ||
    extra.length || (meta ? id !== undefined : !id) || (op === 'new' && !values.channel) || (seconds && values.timeout)) usage();
const timeout = values.timeout ?? seconds;
if (timeout !== undefined && (!waits || !/^\d+$/.test(timeout) || +timeout < 1 || +timeout > 300)) usage();
const req = { op, id, ...values, timeout: timeout ? Number(timeout) : undefined };
if (values.limit !== undefined) req.limit = Number(values.limit);
if (op === 'send' || op === 'ask' || op === 'new') {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const part of process.stdin) {
    text += part;
    if (Buffer.byteLength(text) > 16384) { console.error('Body exceeds 16 KiB.'); process.exit(2); }
  }
  req.text = text;
}
const ssh = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'ClearAllForwardings=yes', '-o', 'StrictHostKeyChecking=yes', alias, 'codex-baton relay'], {
  shell: false, windowsHide: true, stdio: ['pipe','inherit','inherit'], timeout: ((req.timeout || 45) + 60) * 1000
});
ssh.on('error', () => { console.error('SSH unavailable.'); process.exitCode = 1; });
ssh.stdin.on('error', () => { process.exitCode = 1; });
ssh.on('close', code => { if (code !== 0) process.exitCode = code > 0 ? code : 1; });
ssh.stdin.end(JSON.stringify(req) + '\n');
