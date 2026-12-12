// Neither RPC errors nor unexpected exceptions are safe to forward to a remote peer.
export class BatonError extends Error {
  constructor(code, message, cause) {
    super(message, { cause });
    this.code = code;
  }
}
export function check(condition, code, message) {
  if (!condition) throw new BatonError(code, message);
}
export function problem(error) {
  return error instanceof BatonError
    ? { ok: false, error: error.code, message: error.message }
    : { ok: false, error: 'internal', message: 'Local operation failed. Check the host; do not resend with a new ID.' };
}
export function threadId(value) {
  check(typeof value === 'string' && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value),
    'bad_thread', 'Provide the exact local Codex thread UUID.');
  return value.toLowerCase();
}
export const uuidPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export function channelName(value = 'default') {
  check(typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(value), 'bad_channel', 'Use a channel of 1–48 ASCII alphanumerics, hyphens or underscores, or a thread UUID.');
  return value.toLowerCase();
}
export function label(value) {
  check(typeof value === 'string' && /^[\p{L}\p{N}_.-]{1,32}$/u.test(value), 'bad_agent', 'Use 1-32 letters, digits, dots, underscores or hyphens.');
  return value;
}
