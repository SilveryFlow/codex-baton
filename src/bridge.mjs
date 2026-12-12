import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { BatonError, check, threadId, label } from './errors.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const users = turn => turn.items.filter(i => i.type === 'userMessage');
const fingerprint = t => !t ? null : digest(JSON.stringify([t.id, users(t).map(i => [i.clientId, i.content])]));
const message = (s, text) => `[${s.agent}] ${text}`;
const isOriginal = (content, r) => content?.length === 1 && content[0].type === 'text' &&
  typeof content[0].text === 'string' && digest(content[0].text) === r.hash;
const finished = t => t && (t.status === 'completed' || t.status === 'failed' ||
  (t.status === 'interrupted' && t.completedAt != null));
const ready = ({ queue, turns }) => queue.length === 0 && finished(turns[0]);
const sameQueueItem = (q, r) => q.clientUserMessageId === r.clientId && (!r.queueId || q.id === r.queueId) && isOriginal(q.input, r);

function finalText(t) {
  const finals = t.items.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer');
  if (finals.length !== 1 || finals[0].moderation || finals[0].delivery === 'async' || finals[0].questions?.length) return null;
  const text = finals[0].text;
  return typeof text === 'string' && text.trim() ? text : null;
}

// Only an exact, adjacent, single-user turn belongs to the remote caller. A
// persisted "interrupted" without an end time also occurs during a LIVE turn.
// Never infer cancellation from that snapshot and never use "the latest reply".
export function observe(state, receipt, snap) {
  const { queue, turns } = snap;
  const [top, prior] = turns;
  const hold = reason => ({ phase: 'held', reason });
  if (!top && state.anchor !== null) return hold('history_changed');
  if (!receipt) {
    if (fingerprint(top) !== state.anchor || queue.length) return hold('owner_activity');
    if (top && !finished(top)) return hold('unsettled');
    return { phase: 'idle' };
  }
  const own = queue.filter(q => sameQueueItem(q, receipt));
  if (queue.length !== own.length || own.length > 1) return hold('owner_activity');
  if (fingerprint(top) === state.anchor) {
    return own.length ? { phase: 'queued', queueId: own[0].id } : { phase: 'unconfirmed' };
  }
  if (fingerprint(prior) !== state.anchor) return hold('history_changed');
  const inputs = users(top);
  if (!inputs.length && !finished(top)) return { phase: 'unconfirmed' };
  if (inputs.length !== 1 || inputs[0].clientId !== receipt.clientId || !isOriginal(inputs[0].content, receipt)) return hold('owner_activity');
  if (receipt.turnId && receipt.turnId !== top.id) return hold('history_changed');
  if (own.length) return { phase: 'unconfirmed' }; // observed both sides of a dequeue
  if (!finished(top)) return { phase: 'observed', turnId: top.id };
  if (top.status !== 'completed') return hold('stopped_or_failed');
  if (!finalText(top)) return hold('no_unique_final');
  return { phase: 'completed', turnId: top.id, answerHash: digest(finalText(top)) };
}

export function requestId(id) {
  check(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id), 'bad_id', 'Use a stable ID of 1-64 ASCII letters, digits, dots, hyphens or underscores.');
  return id;
}
export function body(text) {
  check(typeof text === 'string' && text.trim() && text.isWellFormed() && Buffer.byteLength(text) <= 16384 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text), 'bad_text', 'Provide non-empty UTF-8 text up to 16 KiB without control characters.');
  return text.replace(/\r\n?/g, '\n');
}
function publicStatus(s) {
  return { ok: true, paused: Boolean(s.pause), reason: s.pause, pending: s.active, remaining: Math.max(0, s.limit - s.used) };
}
function receiptView(s, r) {
  return { ...publicStatus(s), id: r.id, phase: r.phase };
}

export class Bridge {
  constructor(ledger, codex) { this.db = ledger; this.codex = codex; }
  bound() {
    const state = this.db.state();
    check(state?.thread, 'not_bound', 'The owner must bind a dedicated thread locally.');
    return state;
  }
  async doctor(target) {
    const id = threadId(target || this.bound().thread);
    const info = await this.codex.inspect(id);
    const snap = await this.codex.snapshot(id);
    return { ok: true, ...info, queueReadable: true, historyReadable: true, baselineReady: Boolean(ready(snap)),
      desktopOwner: 'unverified' };
  }
  async bind(target, agent = 'Muse', limit = 1, origin = 'bound') {
    const thread = threadId(target);
    label(agent);
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 50, 'bad_limit', 'The owner must set a limit between 1 and 50.');
    check(!this.db.state() && !this.db.routeOf(thread), 'bound', 'Channel or thread already bound. Select its existing alias.');
    await this.codex.inspect(thread);
    const snap = await this.codex.snapshot(thread);
    check(ready(snap), 'not_idle', 'Finish a first turn in the desktop and clear any queue before binding.');
    const state = this.db.save(null, { thread, origin, agent, limit, used: 0, pause: null, active: null, anchor: fingerprint(snap.turns[0]) });
    return { ...publicStatus(state), agent, thread };
  }
  async sync() {
    const s = this.bound();
    if (s.pause) return s;
    const r = s.active ? this.db.receipt(s.active) : null;
    check(!s.active || r, 'ledger', 'Missing active receipt. Check the local ledger.');
    const snap = await this.codex.snapshot(s.thread);
    const result = observe(s, r, snap);
    const next = { ...s };
    if (result.phase === 'held') next.pause = result.reason;
    if (result.phase === 'completed') {
      next.anchor = fingerprint(snap.turns[0]);
      next.active = null;
      if (s.used >= s.limit) next.pause = 'limit';
    }
    const updated = r ? { ...r, ...result } : null;
    if (next.pause !== s.pause || JSON.stringify(updated) !== JSON.stringify(r)) return this.db.save(s, next, updated);
    check(this.bound().rev === s.rev, 'changed', 'Channel changed. Retry with the same ID.');
    return s;
  }
  async status() {
    const s = await this.sync();
    return { ...publicStatus(s), phase: s.active ? this.db.receipt(s.active).phase : 'idle' };
  }
  async send(id, text, signal) {
    requestId(id);
    const input = message(this.bound(), body(text));
    const hash = digest(input);
    const s = await this.sync();
    if (s.origin === 'new' && s.used === 0) {
      check(s.firstId === id && s.firstHash === hash, 'first_pending', 'Repeat the original new request to complete setup.');
    }
    const existing = this.db.receipt(id);
    if (existing) {
      check(existing.hash === hash, 'id_conflict', 'That request ID was used with different text.');
      return { ...receiptView(s, existing), duplicate: true };
    }
    check(!s.pause && s.used < s.limit, 'paused', 'Wait for the owner to resume locally.');
    check(!s.active, 'busy', 'A request is outstanding. Read its receipt instead of sending another.');
    const r = { id, clientId: randomUUID(), hash, phase: 'unconfirmed' };
    // Reserve durably BEFORE the one remote write, including in the crash window.
    // Other callers can observe it but never replay an ambiguous submission.
    signal?.throwIfAborted();
    const reserved = this.db.save(s, { ...s, active: id, used: s.used + 1 }, r);
    let queueId;
    try { queueId = await this.codex.enqueue(s.thread, r.clientId, input); }
    catch { return { ...receiptView(this.bound(), this.db.receipt(id)), checkDelivery: true }; }
    const latest = this.bound();
    if (latest.rev !== reserved.rev) return receiptView(latest, this.db.receipt(id));
    const queued = { ...r, phase: 'queued', queueId };
    this.db.save(reserved, reserved, queued);
    return receiptView(reserved, queued);
  }
  async read(id) {
    requestId(id);
    check(this.db.receipt(id), 'unknown_id', 'No such request on this channel.');
    const s = await this.sync();
    const r = this.db.receipt(id);
    const view = receiptView(s, r);
    if (r.phase !== 'completed') return view;
    const t = await this.codex.findTurn(s.thread, r.turnId);
    const answer = t && finalText(t);
    check(t?.id === r.turnId && t.status === 'completed' && users(t).length === 1 && users(t)[0].clientId === r.clientId &&
      isOriginal(users(t)[0].content, r) && answer && digest(answer) === r.answerHash,
      'unavailable', 'The original final answer is unavailable or changed. Nothing was substituted.');
    this.db.state(); // Re-check the remote gate after the asynchronous read.
    return { ...view, answer };
  }
  async wait(id, seconds = 45, emit = null, signal) {
    check(Number.isInteger(seconds) && seconds >= 1 && seconds <= 300, 'bad_timeout', 'Timeout must be 1-300 seconds.');
    const end = Date.now() + seconds * 1000;
    let last;
    for (;;) {
      signal?.throwIfAborted();
      const result = await this.read(id);
      if (result.paused || ['completed', 'cancelled', 'abandoned', 'held'].includes(result.phase)) return result;
      if (Date.now() >= end) return { ...result, timedOut: true };
      if (last !== result.phase) emit?.(result);
      last = result.phase;
      await delay(Math.min(1500, Math.max(0, end - Date.now())), undefined, { signal });
    }
  }
  pause() {
    const s = this.bound();
    return publicStatus(this.db.save(s, { ...s, pause: s.pause || 'manual' }));
  }
  async cancel(id) {
    const s = this.bound();
    check(s.active === requestId(id), 'not_pending', 'Only the current pending request can be withdrawn.');
    const r = this.db.receipt(id);
    const { queue } = await this.codex.snapshot(s.thread);
    const matches = queue.filter(q => sameQueueItem(q, r));
    check(matches.length === 1, 'not_queued', 'Not uniquely found in the queue. Use Stop in the desktop for a running turn.');
    const paused = this.db.save(s, { ...s, pause: 'manual' });
    check(await this.codex.withdraw(s.thread, matches[0].id), 'not_queued', 'Could not withdraw. Inspect the desktop.');
    const updated = { ...r, phase: 'cancelled' };
    return receiptView(this.db.save(paused, { ...paused, active: null }, updated), updated);
  }
  async resume(resolveId, limit) {
    const s = this.bound();
    const budget = limit ?? s.limit;
    check(Number.isInteger(budget) && budget >= 1 && budget <= 50, 'bad_limit', 'Limit must be 1-50.');
    check(s.active ? s.active === resolveId && !!s.pause : resolveId === undefined, 'review_required',
      'Inspect the desktop first. Pause and explicitly resolve the pending ID only after work has stopped.');
    const snap = await this.codex.snapshot(s.thread);
    check(ready(snap) || (s.origin === 'new' && !snap.turns.length && !snap.queue.length),
      'not_idle', 'Empty the desktop queue and finish a short local turn if the last stop was ambiguous.');
    const r = s.active ? { ...this.db.receipt(s.active), phase: 'abandoned' } : null;
    return publicStatus(this.db.save(s, { ...s, limit: budget, used: 0, pause: null, active: null, anchor: fingerprint(snap.turns[0]) }, r));
  }
}



