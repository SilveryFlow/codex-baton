import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { body, Bridge } from './bridge.mjs';
import { check, channelName, label, threadId, uuidPattern } from './errors.mjs';
import { dispatch, validate } from './protocol.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
export const deepLink = id => `codex://threads/${threadId(id)}`;

// Strictly local options. Even in all-thread mode a peer cannot choose the
// workspace, change the sender identity, raise a budget or reset a pause.
export function configure(db, options) {
  const changes = {};
  if (options.existing !== undefined) {
    check(['bound', 'all'].includes(options.existing), 'bad_policy', 'Choose --existing bound or all.');
    changes.existing = options.existing;
  }
  if (options.locked !== undefined) {
    check(['on','off'].includes(options.locked), 'bad_policy', 'Choose --locked on or off.');
    changes.locked = options.locked === 'on';
  }
  if (options.new !== undefined) {
    const n = Number(options.new);
    check(Number.isInteger(n) && n >= 0 && n <= 20, 'bad_policy', '--new must be 0–20 remaining slots.');
    changes.create = n;
  }
  if (options.limit !== undefined) {
    const n = Number(options.limit);
    check(Number.isInteger(n) && n >= 1 && n <= 50, 'bad_limit', 'Use --limit 1–50 per new channel.');
    changes.limit = n;
  }
  if (options.agent !== undefined) changes.agent = label(options.agent);
  if (options.workspace !== undefined) {
    check(isAbsolute(options.workspace) && statSync(options.workspace, { throwIfNoEntry: false })?.isDirectory(),
      'bad_workspace', 'Use an existing absolute directory for --workspace.');
    changes.workspace = realpathSync(options.workspace);
  }
  check(!changes.create || changes.workspace || db.policy().workspace, 'bad_workspace', 'Specify the local --workspace before enabling creation.');
  return { ok: true, policy: Object.keys(changes).length ? db.updatePolicy(changes) : db.policy() };
}

// This function runs once per request, never mutating a process-wide default.
// A UUID that already has an alias must use the very same budget and receipts.
export async function route(db, api, raw, signal) {
  const input = validate(raw);
  const p = db.policy();
  db.guard();
  signal?.throwIfAborted();
  if (input.op === 'channels') {
    return { ok: true, channels: db.channels(), existing: p.existing, newRemaining: p.create };
  }
  if (input.op === 'threads') {
    check(!db.remote || p.existing === 'all', 'forbidden', 'Full directory is disabled. Use channels to see shared aliases.');
    const page = await api.directory(input);
    db.guard({ origin: 'auto' });
    return { ok: true, ...page };
  }
  const channel = channelName(input.channel);
  const byId = uuidPattern.test(channel);
  db.channel = byId ? db.routeOf(channel) || channel : channel;
  const b = new Bridge(db, api);
  if (input.op === 'new') {
    const initial = body(input.text);
    const key = digest(JSON.stringify([input.id, input.title ?? null, initial]));
    const { fresh, state, workspace } = db.reserveCreation(key);
    let id = state.thread;
    if (fresh) {
      check(realpathSync(workspace) === workspace && statSync(workspace).isDirectory(), 'bad_workspace', 'The approved workspace changed.');
      id = await api.create(workspace, `[${state.agent}] ${input.title || channel}`);
      db.save(state, { ...state, thread: id, pause: null, firstId: input.id, firstHash: digest(`[${state.agent}] ${initial}`) });
    }
    if (db.remote && !fresh && state.anchor !== null) await api.eligible(id);
    const result = await b.send(input.id, initial, signal);
    const reply = input.timeout ? await b.wait(input.id, input.timeout, null, signal) : result;
    db.guard(state);
    return { ...reply, channel, thread: id, url: deepLink(id), created: fresh };
  }
  let state = db.state();
  if (!state && byId && (input.op === 'ask' || input.op === 'send')) {
    check(!db.remote || p.existing === 'all', 'forbidden', 'Ask the owner to bind this chat, or use an allowed channel.');
    await api.eligible(channel);
    signal?.throwIfAborted();
    await b.bind(channel, p.agent, p.limit, 'auto');
    state = db.state();
  }
  check(state?.thread, state ? 'creation_pending' : 'not_bound', 'No active binding. Check the exact channel name or UUID.');
  // Freshly named empty chats are not indexed until their first turn.
  if (db.remote && state.anchor !== null) await api.eligible(state.thread);
  const out = await dispatch(b, input, signal);
  db.guard(state);
  return { ...out, channel: db.channel };
}

