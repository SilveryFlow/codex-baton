import { body, requestId } from './bridge.mjs';
import { BatonError, check, problem, channelName, uuidPattern } from './errors.mjs';

const fields = {
  channel: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$', description: 'Stable alias or exact authorized UUID. Omission selects default. For new: fresh non-UUID alias.' },
  id: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$', description: 'Stable ID within this channel. Retry with the same ID and channel.' },
  text: { type: 'string', minLength: 1, maxLength: 16384, description: 'Up to 16 KiB UTF-8. The host adds a sender label.' },
  timeout: { type: 'integer', minimum: 1, maximum: 300, description: 'Seconds. ask/wait default to 45. new returns immediately unless set.' },
  title: { type: 'string', minLength: 1, maxLength: 80, description: 'Optional short title for a new conversation.' },
  search: { type: 'string', minLength: 1, maxLength: 120, description: 'Search titles, not message history.' },
  limit: { type: 'integer', minimum: 1, maximum: 50 },
  cursor: { type: 'string', minLength: 1, maxLength: 4096 }
};
const operations = new Map([
  ['status', [['channel'], 'Check one channel. Stop when paused.']],
  ['send', [['channel','id','text'], 'Submit once to the selected local chat. A receipt is not an answer.']],
  ['ask', [['channel','id','text','timeout'], 'Submit once; wait for a verified answer. Keep the channel and ID on timeout.']],
  ['read', [['channel','id'], 'Read only this channel’s matching receipt/answer.']],
  ['wait', [['channel','id','timeout'], 'Poll an existing ID without replaying the message.']],
  ['channels', [[], 'List shared aliases, remaining budgets and access mode. No chat history.']],
  ['threads', [['search','limit','cursor'], 'Opt-in all mode only. List local interactive chat IDs and names. Supply an exact UUID as channel.']],
  ['new', [['channel','id','text','title','timeout'], 'Use an owner-granted slot to create a new chat and queue the first message. Retry only with the identical alias, ID, title and text.']]
]);
export const tools = Array.from(operations, ([op, [keys, description]]) => ({
  name: `baton_${op}`, description, inputSchema: {
    type: 'object', additionalProperties: false,
    required: keys.filter(k => k === 'text' || k === 'id' || (op === 'new' && k === 'channel')),
    properties: Object.fromEntries(keys.map(k => [k, fields[k]]))
  }
}));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// No filesystem path, process argument, raw RPC or owner operation on the wire.
export function validate(input) {
  check(object(input) && operations.has(input.op), 'bad_op', 'Unsupported peer operation.');
  const [keys] = operations.get(input.op);
  check(Object.keys(input).every(k => k === 'op' || keys.includes(k)), 'bad_args', 'Unknown argument.');
  if (keys.includes('id')) requestId(input.id);
  if (keys.includes('text')) body(input.text);
  if (input.channel !== undefined) channelName(input.channel);
  if (input.op === 'new') {
    check(input.channel && !uuidPattern.test(input.channel) && channelName(input.channel) !== 'default', 'bad_channel', 'New chats need a fresh, non-default alias, not a UUID.');
  }
  for (const key of ['title','search','cursor']) {
    const v = input[key];
    if (v !== undefined) check(typeof v === 'string' && v.trim() && v.isWellFormed() && v.length <= fields[key].maxLength &&
      !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(v), 'bad_args', 'Invalid title, query or cursor.');
  }
  if (input.limit !== undefined) check(Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= 50, 'bad_limit', 'Page limit must be 1–50.');
  if (input.timeout !== undefined) check(Number.isInteger(input.timeout) && input.timeout >= 1 && input.timeout <= 300,
    'bad_timeout', 'Timeout must be 1-300 seconds.');
  return input;
}
export async function dispatch(bridge, input, signal) {
  const { op, id, text, timeout } = validate(input);
  signal?.throwIfAborted();
  if (op === 'status') return bridge.status();
  if (op === 'read') return bridge.read(id);
  if (op === 'send') return bridge.send(id, text, signal);
  if (op === 'ask') await bridge.send(id, text, signal);
  return bridge.wait(id, timeout, null, signal);
}

const MAX = 128 * 1024;
function decode(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new BatonError('bad_json', 'Expected one UTF-8 JSON object.'); }
}
export async function readOne(stream) {
  const parts = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    check(size <= MAX, 'too_large', 'Request exceeds 128 KiB.');
    parts.push(chunk);
  }
  return validate(decode(Buffer.concat(parts)));
}
async function* frames(stream) {
  let buf = Buffer.alloc(0);
  for await (const chunk of stream) {
    buf = Buffer.concat([buf, chunk]);
    let end;
    while ((end = buf.indexOf(10)) >= 0) {
      check(end <= MAX, 'too_large', 'MCP frame exceeds 128 KiB.');
      if (end) yield buf.subarray(0, end);
      buf = buf.subarray(end + 1);
    }
    check(buf.length <= MAX, 'too_large', 'MCP frame exceeds 128 KiB.');
  }
  if (buf.length) yield buf;
}

// Minimal MCP stdio tools server. Keep stdin flowing for pings and cancellation
// while a long poll is running; no background send queue survives disconnection.
export async function mcp(stream, write, invoke) {
  let stage = 'new';
  const running = new Map();
  const response = (id, payload) => write({ jsonrpc: '2.0', id, ...payload });
  const error = (id, code, message) => response(id, { error: { code, message } });
  const toolResult = (id, value) => response(id, { result: {
    content: [{ type: 'text', text: JSON.stringify(value) }], isError: value.ok === false
  } });
  try {
    for await (const line of frames(stream)) {
      let req;
      try { req = decode(line); } catch { error(null, -32700, 'Parse error'); continue; }
      if (!object(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string' ||
        (req.id !== undefined && typeof req.id !== 'string' && !Number.isSafeInteger(req.id))) {
        error(null, -32600, 'Invalid request'); continue;
      }
      const { id, method, params } = req;
      if (id === undefined) {
        if (method === 'notifications/initialized' && stage === 'negotiated') stage = 'ready';
        if (method === 'notifications/cancelled') running.get(params?.requestId)?.abort();
        continue;
      }
      if (running.has(id)) { error(id, -32600, 'Duplicate active ID'); continue; }
      if (method === 'initialize' && stage === 'new') {
        stage = 'negotiated';
        response(id, { result: { protocolVersion: '2025-06-18', capabilities: { tools: {} },
          serverInfo: { name: 'codex-baton', version: '0.2.0' },
          instructions: 'Use baton_channels first. Keep channel + ID stable. No resending on timeout. Stop when paused.' } });
      } else if (method === 'ping') response(id, { result: {} });
      else if (stage !== 'ready') error(id, -32002, 'Not initialized');
      else if (method === 'tools/list') response(id, { result: { tools } });
      else if (method === 'tools/call') {
        const tool = tools.find(t => t.name === params?.name);
        const args = params?.arguments ?? {};
        if (!tool || !object(args) || Object.hasOwn(args, 'op')) { error(id, -32602, 'Unknown tool or invalid arguments'); continue; }
        if (running.size >= 4) { error(id, -32000, 'Too many active calls'); continue; }
        const ctrl = new AbortController();
        running.set(id, ctrl);
        const input = { ...args, op: tool.name.slice(6) };
        Promise.resolve().then(() => invoke(validate(input), ctrl.signal)).catch(problem).then(value => {
          if (!ctrl.signal.aborted) toolResult(id, value);
        }).finally(() => running.delete(id));
      } else error(id, -32601, 'Method not found');
    }
  } finally { for (const ctrl of running.values()) ctrl.abort(); }
}


