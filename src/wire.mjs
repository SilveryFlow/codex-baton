import { once } from 'node:events';

export function requireThat(ok, code = 'invalid_frame') {
  if (!ok) throw Object.assign(new Error(code), { baton: code });
}
export const id = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(s);
export const uuid = s => typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
export const body = s => typeof s === 'string' && !!s.trim() && s.isWellFormed() &&
  Buffer.byteLength(s) <= 16384 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(s);

const shapes = {
  subscribe: [],
  rooms: ['id'],
  create: ['id'],
  received: ['event'],
  ack: ['event'],
  send: ['id','thread','mode','text'],
  reply: ['id','thread','mode','text','question']
};

export function validate(m) {
  requireThat(m?.v === 2, 'v2_required');
  requireThat(typeof m.type === 'string' && Object.hasOwn(shapes,m.type));
  const keys = shapes[m.type];
  requireThat(Object.keys(m).length === keys.length + 2 && keys.every(k => Object.hasOwn(m,k)));
  if (keys.includes('event')) requireThat(uuid(m.event));
  if (keys.includes('id')) requireThat(id(m.id));
  if (m.type === 'send' || m.type === 'reply') {
    requireThat(uuid(m.thread) && body(m.text));
    requireThat(['queue','steer'].includes(m.mode), 'explicit_mode_required');
    if (m.type === 'reply') requireThat(uuid(m.question));
  }
  return m;
}

// Newline framing with bounded input and strict UTF-8. A partial final frame is
// never a command. No raw RPCs, paths, command strings or negotiation.
export async function* frames(stream) {
  let buf = Buffer.alloc(0);
  const decode = new TextDecoder('utf8',{fatal:true});
  for await (const chunk of stream) {
    buf = Buffer.concat([buf,chunk]);
    for (;;) {
      const end = buf.indexOf(10);
      requireThat((end < 0 ? buf.length : end) <= 131072,'frame_too_large');
      if (end < 0) break;
      const line = buf.subarray(0,end);
      buf = buf.subarray(end+1);
      yield JSON.parse(decode.decode(line));
    }
  }
  requireThat(!buf.length,'truncated_frame');
}
export async function write(stream,packet) {
  if (!stream.write(JSON.stringify(packet)+'\n')) await once(stream,'drain');
}
