import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { BatonError, check, threadId as asId, uuidPattern } from './errors.mjs';

// One short-lived local client. A failed request is never retried here: a broken
// pipe after a write can mean either "not sent" or "already in the queue".
export class Rpc {
  #proc;
  #pending = new Map();
  #seq = 0;
  #failure;
  constructor({ exe = process.env.BATON_CODEX || (process.platform === 'win32' ? 'codex.exe' : 'codex'),
    env = process.env, cwd = process.cwd(), args = ['app-server', '--stdio'], timeout = 12000 } = {}) {
    this.timeout = timeout;
    const proc = this.#proc = spawn(exe, args, { stdio: ['pipe', 'pipe', 'ignore'], cwd, env, windowsHide: true, shell: false });
    this.exited = new Promise(resolve => proc.once('close', resolve));
    const fail = () => this.close(new BatonError('codex_closed', 'Codex app-server unavailable. Verify the executable, user and CODEX_HOME.'));
    proc.on('error', fail);
    proc.stdin.on('error', fail);
    proc.stdout.on('error', fail);
    proc.on('close', fail);
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return fail(); }
      if (msg?.method !== undefined) {
        // A history/queue client should NEVER approve tools or act as the owner.
        if (msg.id !== undefined) this.#write({ id: msg.id, error: { code: -32601, message: 'Not supported' } });
        return;
      }
      const pending = this.#pending.get(msg?.id);
      if (!pending) return;
      this.#pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.reject(new BatonError('codex_rpc', `${pending.method} rejected by Codex (${Number(msg.error.code)}).`, msg.error));
      else if (msg.result == null) pending.reject(new BatonError('protocol', 'Missing Codex RPC result.'));
      else pending.resolve(msg.result);
    });
    lines.on('error', fail);
  }
  #write(message) {
    if (!this.#failure) this.#proc.stdin.write(JSON.stringify(message) + '\n');
  }
  async init() {
    const info = await this.call('initialize', {
      clientInfo: { name: 'codex_baton', title: 'Codex Baton', version: '0.2.0' },
      capabilities: { experimentalApi: true }
    });
    this.#write({ method: 'initialized', params: {} });
    return info;
  }
  call(method, params) {
    if (this.#failure) return Promise.reject(this.#failure);
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new BatonError('codex_timeout', `${method} timed out. Check the same request ID.`)), this.timeout);
      this.#pending.set(id, { resolve, reject, timer, method });
      this.#write({ method, params, id });
    });
  }
  close(error = new BatonError('closed', 'Local connection closed.')) {
    if (this.#failure) return;
    this.#failure = error;
    for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.#pending.clear();
    const p = this.#proc;
    p.stdin.end();
    if (p.pid && p.exitCode === null && p.signalCode === null) {
      const timer = setTimeout(() => p.kill(), 1500);
      timer.unref();
      p.once('close', () => clearTimeout(timer));
    }
  }
}

export class Codex {
  constructor(rpc, factory = () => new Rpc()) { this.rpc = rpc; this.factory = factory; }
  async directory({ search, limit = 20, cursor, only } = {}) {
    const response = await this.rpc.call('thread/list', {
      archived: false, currentAccountOnly: true, useStateDbOnly: true, modelProviders: [],
      sourceKinds: ['vscode', 'cli', 'appServer'], sortKey: 'updated_at', sortDirection: 'desc',
      limit, searchTerm: search, cursor, includedThreadIds: only ? [asId(only)] : undefined
    });
    check(Array.isArray(response.data), 'protocol', 'Incomplete thread directory.');
    // Never project prompts, cwd, preview, source paths, internal metadata or sub-agents.
    const threads = response.data.filter(t => t && uuidPattern.test(t.id) && (!only || t.id === only) &&
      !t.parentThreadId && !t.attachedToThreadId && !t.ephemeral && !t.archived &&
      ['vscode','cli','appServer'].includes(t.source) && t.canAcceptDirectInput !== false)
      .map(t => ({ thread: t.id, title: typeof t.name === 'string' ? t.name.slice(0, 160) : null, updatedAt: t.updatedAt }));
    return { threads, nextCursor: response.nextCursor ?? null };
  }
  async eligible(id) {
    const { threads } = await this.directory({ only: id, limit: 1 });
    check(threads.length === 1 && threads[0].thread === id, 'not_available', 'Not an eligible, indexed local chat of this account.');
  }
  async create(cwd, name) {
    // A bare start can be transient. Name the blank chat so it persists, then
    // release the creator before the other app-server queues the first message.
    const creator = this.factory();
    let id;
    try {
      await creator.init();
      const { thread } = await creator.call('thread/start', {
        cwd, ephemeral: false, historyMode: 'paginated', sandbox: 'read-only', approvalPolicy: 'on-request'
      });
      id = asId(thread?.id);
      check(!thread.ephemeral && !thread.parentThreadId && !thread.attachedToThreadId, 'bad_target', 'Unexpected new thread type.');
      await creator.call('thread/name/set', { threadId: id, name });
      const result = await creator.call('thread/unsubscribe', { threadId: id });
      check(result.status === 'unsubscribed', 'creation_pending', 'Could not confirm release of new thread.');
    } finally {
      creator.close();
      await creator.exited;
    }
    await this.inspect(id);
    const snap = await this.snapshot(id);
    check(!snap.turns.length && !snap.queue.length, 'creation_pending', 'The newly created chat is not empty. Inspect locally.');
    return id;
  }
  async inspect(threadId) {
    const { thread } = await this.rpc.call('thread/read', { threadId, includeTurns: false });
    check(thread?.id === threadId && !thread.ephemeral && !thread.parentThreadId && !thread.attachedToThreadId && thread.canAcceptDirectInput !== false,
      'bad_target', 'Select a persisted, local, top-level thread with direct input enabled.');
    return { version: thread.cliVersion, source: typeof thread.source === 'string' ? thread.source : 'other' };
  }
  async snapshot(threadId) {
    // Read the queue before the turns to reduce the window when a message has
    // been consumed but not persisted. Missing data is always non-terminal.
    const queue = await this.rpc.call('thread/queue/list', { threadId, limit: 100 });
    const turns = await this.rpc.call('thread/turns/list', { threadId, itemsView: 'full', sortDirection: 'desc', limit: 2 });
    check(Array.isArray(queue.data) && !queue.nextCursor && Array.isArray(turns.data) &&
      turns.data.every(t => t.id && t.itemsView === 'full' && Array.isArray(t.items)), 'protocol', 'Incomplete Codex snapshot.');
    return { queue: queue.data, turns: turns.data };
  }
  async findTurn(threadId, id) {
    let cursor;
    for (let n = 0; n < 16; n++) {
      const page = await this.rpc.call('thread/turns/list', { threadId, itemsView: 'full', sortDirection: 'desc', limit: 8, cursor });
      const match = page.data.find(t => t.id === id);
      if (match || !page.nextCursor) return match?.itemsView === 'full' ? match : undefined;
      cursor = page.nextCursor;
    }
    return undefined;
  }
  async enqueue(threadId, clientId, text) {
    const { queuedSubmission: q } = await this.rpc.call('thread/queue/add', {
      threadId, clientUserMessageId: clientId, input: [{ type: 'text', text }]
    });
    check(q?.clientUserMessageId === clientId && typeof q.id === 'string' && q.id, 'unconfirmed', 'No matching queue receipt.');
    return q.id;
  }
  async withdraw(threadId, queuedSubmissionId) {
    const r = await this.rpc.call('thread/queue/delete', { threadId, queuedSubmissionId });
    return r.deleted === true;
  }
}




