#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Bridge } from '../src/bridge.mjs';
import { Ledger } from '../src/ledger.mjs';
import { Codex, Rpc } from '../src/codex.mjs';
import { BatonError, check, problem, channelName, uuidPattern } from '../src/errors.mjs';
import { mcp, readOne, validate } from '../src/protocol.mjs';
import { configure, route } from '../src/router.mjs';
import { desktop, openDesktop } from '../src/desktop.mjs';

process.umask(0o077);
const [cmd, ...args] = process.argv.slice(2);
const write = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const usage = `Codex Baton 0.2.0 • local Codex threads, human supervised

  doctor [UUID]                          read-only compatibility check
  threads [--search TITLE] [--limit N] [--cursor TOKEN]   local chat directory
  bind UUID [--channel NAME] [--agent Muse] [--limit 1]   one alias per thread
  channels                               show routes and remaining budgets
  policy [--existing bound|all] [--new 0..20] [--workspace ABSOLUTE_DIR]
         [--limit 1..50] [--agent Muse] [--locked on|off]  host settings
  new ID TEXT --channel NAME [--title TITLE] [--timeout 45]   create + enqueue
  desktop [--once]                       open recently queued chats here (Ctrl+C to stop)
  open [UUID] [--channel NAME]           request desktop navigation manually

These commands accept --channel NAME_OR_UUID (omitted = default):
  status                                 check the gate and pending ID
  send ID TEXT                           enqueue once
  ask ID TEXT [--timeout 45]             enqueue once, then wait
  read ID                                fetch one matching receipt/answer
  wait ID [--timeout 45]                 wait again without resending
  watch ID [--timeout 45]                emit status changes
  pause                                  block new submissions (not a desktop Stop)
  cancel ID                              withdraw this exact queued input only
  resume [--limit N] [--resolve ID]      owner review and reset channel budget

Fixed SSH commands: relay (one JSON object to EOF) or mcp (stdio tools).
Host environment: BATON_HOME (private absolute path), BATON_CODEX (native executable).`;

// Each request owns its connection and route, including parallel MCP calls.
async function run(fn, { offline = false, noLedger = false, remote = false, channel, signal } = {}) {
  const db = noLedger ? null : new Ledger(undefined, channelName(channel), remote);
  let rpc;
  try {
    signal?.throwIfAborted();
    db?.guard();
    if (!offline) { rpc = new Rpc(); await rpc.init(); }
    signal?.throwIfAborted();
    return await fn(db, new Codex(rpc));
  } finally { rpc?.close(); db?.close(); }
}
function invoke(request, signal, remote = true) {
  return run((db, api) => route(db, api, request, signal), { signal, remote, offline: request.op === 'channels' });
}

async function main() {
  if (!cmd || ['-h', '--help', 'help'].includes(cmd)) { console.log(usage); return; }
  if (cmd === '--version') { console.log('0.2.0'); return; }
  if (cmd === 'mcp' || cmd === 'relay') {
    check(args.length === 0, 'bad_args', 'Remote entry takes no arguments.');
    if (cmd === 'mcp') return mcp(process.stdin, write, invoke);
    return write(await invoke(await readOne(process.stdin)));
  }
  const commands = new Map([
    ['doctor', [0, 1, 'channel']], ['bind', [1, 1, 'channel', 'agent', 'limit']], ['pause', [0, 0, 'channel']],
    ['cancel', [1, 1, 'channel']], ['resume', [0, 0, 'channel', 'limit', 'resolve']], ['status', [0, 0, 'channel']],
    ['send', [2, 2, 'channel']], ['ask', [2, 2, 'channel', 'timeout']], ['read', [1, 1, 'channel']],
    ['wait', [1, 1, 'channel', 'timeout']], ['watch', [1, 1, 'channel', 'timeout']], ['channels', [0, 0]],
    ['threads', [0, 0, 'search', 'limit', 'cursor']], ['new', [2, 2, 'channel', 'title', 'timeout']],
    ['policy', [0, 0, 'existing', 'new', 'workspace', 'agent', 'limit', 'locked']],
    ['desktop', [0, 0, 'once']], ['open', [0, 1, 'channel']]
  ]);
  check(commands.has(cmd), 'bad_op', 'Unknown command. Run codex-baton --help.');
  const [min, max, ...opts] = commands.get(cmd);
  let parsed;
  try { parsed = parseArgs({ args, allowPositionals: true, options: Object.fromEntries(opts.map(k => [k, { type: k === 'once' ? 'boolean' : 'string' }])) }); }
  catch { throw new BatonError('bad_args', 'Invalid options. Run codex-baton --help.'); }
  const { values: v, positionals: p } = parsed;
  check(p.length >= min && p.length <= max, 'bad_args', 'Wrong argument count. Run codex-baton --help.');
  const [id, text] = p;
  for (const key of ['limit', 'timeout']) if (v[key] !== undefined) v[key] = Number(v[key]);
  const local = {
    doctor: b => b.doctor(id), bind: b => b.bind(id, v.agent, v.limit), cancel: b => b.cancel(id),
    pause: b => b.pause(), resume: b => b.resume(v.resolve, v.limit), watch: b => b.wait(id, v.timeout, write),
    policy: b => configure(b.db, v), desktop: b => desktop(b.db, write, v.once), open: b => openDesktop(id || b.bound().thread)
  };
  if (Object.hasOwn(local, cmd)) {
    const out = await run((db, api) => {
      if (db && uuidPattern.test(db.channel)) {
        check(cmd !== 'bind', 'bad_channel', 'Use a non-UUID alias when binding.');
        db.channel = db.routeOf(db.channel) || db.channel;
      }
      return local[cmd](new Bridge(db, api));
    }, { offline: ['pause','policy','open','desktop'].includes(cmd), noLedger: cmd === 'doctor' && !!id, channel: v.channel });
    if (out !== undefined) write(out);
    return;
  }
  const input = { op: cmd, ...v };
  if (id !== undefined) input.id = id;
  if (text !== undefined) input.text = text;
  write(await invoke(validate(input), undefined, false));
}
main().catch(e => {
  const out = problem(e);
  if (cmd === 'mcp') console.error(out.message);
  else write(out);
  process.exitCode = 1;
});
