// Test code. What a server is allowed to say, written down a second time and independently of the guards: the fuzz compares every
// passed check with it. An oracle may allow more than the checker does, never less than the protocol demands: a passed case the
// oracle does not allow is a wrong acceptance.

// ---- PostgreSQL: bytes that may be put in front of a correct answer without changing its meaning ----

interface Frame {
  readonly type: string;
  readonly body: Buffer;
}

function frames(bytes: Buffer): Frame[] | null {
  const out: Frame[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (bytes.length - at < 5) return null;
    const length = bytes.readInt32BE(at + 1);
    if (length < 4 || at + 1 + length > bytes.length) return null;
    out.push({ type: bytes.toString('latin1', at, at + 1), body: bytes.subarray(at + 5, at + 1 + length) });
    at += 1 + length;
  }
  return out;
}

// ParameterStatus: two strings, nothing else.
function isParameter(body: Buffer): boolean {
  return body.length > 0 && body.at(-1) === 0 && [...body].filter((byte) => byte === 0).length === 2;
}

// NoticeResponse: fields of a letter and a string, then one zero.
function isNotice(body: Buffer): boolean {
  let rest = body;
  while (rest.length > 1) {
    if (!/^[A-Za-z]$/.test(rest.toString('latin1', 0, 1))) return false;
    const end = rest.indexOf(0, 1);
    if (end < 0) return false;
    rest = rest.subarray(end + 1);
  }
  return rest.length === 1 && rest[0] === 0;
}

export type PgPlace = 'login' | 'scram' | 'starting' | 'ready';

// Notices may come at any time, parameters after AuthenticationOk, key data while the session starts. A server that asks for the
// password in clear text or MD5 before it says "ok" is within the protocol (whether it may is an open question, M4).
export function pgMayPrecede(bytes: Buffer, place: PgPlace): boolean {
  const list = frames(bytes);
  if (list === null) return false;
  return list.every(({ type, body }) => {
    if (type === 'N') return isNotice(body);
    if (type === 'S') return (place === 'starting' || place === 'ready') && isParameter(body);
    if (type === 'K') return place === 'starting' && body.length === 8;
    if (type === 'R') return place === 'login' && ((body.length === 4 && body.readInt32BE(0) === 3) || (body.length === 8 && body.readInt32BE(0) === 5));
    return false;
  });
}

// ---- Redis: the one reply a command may get ----

export function redisMayReply(bytes: Buffer, command: 'auth' | 'ping' | 'info'): boolean {
  if (command === 'auth') return bytes.equals(Buffer.from('+OK\r\n'));
  if (command === 'ping') return bytes.equals(Buffer.from('+PONG\r\n'));
  const text = bytes.toString('latin1');
  const length = /^\$(0|[1-9]\d{0,6})\r\n/.exec(text);
  return length !== null && text.length === length[0].length + Number(length[1]) + 2 && text.endsWith('\r\n');
}

// ---- RabbitMQ: a complete HTTP answer with the documented body ----

function chunked(text: string): string | null {
  let rest = text;
  let body = '';
  for (;;) {
    const head = /^([0-9A-Fa-f]{1,8})(?:;[^\r\n]*)?\r\n/.exec(rest);
    if (head === null) return null;
    const size = Number.parseInt(head[1] ?? '', 16);
    rest = rest.slice(head[0].length);
    if (size === 0) return /^(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+:[^\r\n\0]*\r\n)*\r\n$/.test(rest) ? body : null;
    if (rest.length < size + 2 || rest.slice(size, size + 2) !== '\r\n') return null;
    body += rest.slice(0, size);
    rest = rest.slice(size + 2);
  }
}

function httpBody(bytes: Buffer): string | null {
  const text = bytes.toString('latin1');
  const end = text.indexOf('\r\n\r\n');
  if (end < 0) return null;
  const [status = '', ...lines] = text.slice(0, end).split('\r\n');
  if (!/^HTTP\/1\.[01] 200(?: [\t\x20-\x7e\x80-\xff]*)?$/.test(status)) return null;
  const found: Record<'length' | 'transfer', string[]> = { length: [], transfer: [] };
  for (const line of lines) {
    const field = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):([\t\x20-\x7e\x80-\xff]*)$/.exec(line);
    if (field === null) return null;
    const name = (field[1] ?? '').toLowerCase();
    const value = (field[2] ?? '').replace(/^[ \t]+/, '').replace(/[ \t]+$/, '');
    if (name === 'content-length') found.length.push(value);
    if (name === 'transfer-encoding') found.transfer.push(value.toLowerCase());
    if (name === 'content-encoding' && value.toLowerCase() !== 'identity') return null;
    if (name === 'upgrade') return null;
  }
  const payload = text.slice(end + 4);
  if (found.length.length === 1 && found.transfer.length === 0) {
    const [length = ''] = found.length;
    return /^\d+$/.test(length) && Number(length) === payload.length ? payload : null;
  }
  if (found.transfer.length === 1 && found.length.length === 0 && found.transfer[0] === 'chunked') return chunked(payload);
  return null;
}

function json(text: string): unknown {
  try {
    const value: unknown = JSON.parse(Buffer.from(text, 'latin1').toString('utf8'));
    return value;
  } catch {
    return undefined;
  }
}

const field = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);

export function rabbitMayAnswer(bytes: Buffer, request: 'health' | 'queues'): boolean {
  const body = httpBody(bytes);
  if (body === null) return false;
  const value = json(body);
  if (request === 'health') return field(value, 'status') === 'ok';
  const items = Array.isArray(value) ? value : field(value, 'items');
  if (!Array.isArray(items)) return false;
  // without a filter both counts are the number of all queues
  if (!Array.isArray(value) && field(value, 'filtered_count') !== items.length && !(field(value, 'filtered_count') === undefined && field(value, 'total_count') === items.length)) return false;
  for (const key of ['total_count', 'item_count']) {
    const count = field(value, key);
    if (!Array.isArray(value) && count !== undefined && count !== items.length) return false;
  }
  const names = items.map((item) => field(item, 'name'));
  const counters = items.flatMap((item) => [field(item, 'messages_ready'), field(item, 'consumers')]);
  return (
    names.every((name) => typeof name === 'string' && name !== '') &&
    new Set(names).size === names.length &&
    counters.every((count) => count === undefined || (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0))
  );
}
