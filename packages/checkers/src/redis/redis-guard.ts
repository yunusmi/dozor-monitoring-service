// Framing guard in front of ioredis. The decoder of ioredis accepts every RESP type of any size and dispatches unsolicited
// replies (a null after the last answer throws out of the event loop). This checker needs three replies only, so everything
// else is refused: one reply per command, a status line or a bounded bulk string, nothing nested, nothing unasked.
import { ByteQueue, GuardError, type Guard } from '../data-shared/index.ts';

export const MAX_INFO_BYTES = 1024 * 1024;
const MAX_STATUS_LINE = 512;
const MAX_ERROR_LINE = 8 * 1024;

const PLUS = 0x2b;
const MINUS = 0x2d;
const DOLLAR = 0x24;
const CR = 0x0d;
const LF = 0x0a;

// AUTH (with or without a user name), PING and INFO are all this checker may say.
const ALLOWED_COMMAND = /^(?:\*[23]\r\n\$4\r\nauth|\*1\r\n\$4\r\n(?:ping|info))\r\n/i;

export type ReplyKind = 'status' | 'bulk';

function refuse(): never {
  throw new GuardError('bad_response');
}

export class RedisGuard implements Guard {
  readonly #queue = new ByteQueue();
  #expected: ReplyKind | null = null;
  #sent = false;
  #errorLine: string | null = null;
  #finished = false;

  // Must be called before each command: says what its reply looks like.
  expect(kind: ReplyKind): void {
    this.#expected = kind;
    this.#sent = false;
  }

  // The error reply of the server, for classification only. It never leaves the checker.
  get errorLine(): string | null {
    return this.#errorLine;
  }

  outgoing(chunk: Buffer): Buffer {
    if (this.#expected === null || this.#sent || !ALLOWED_COMMAND.test(chunk.toString('latin1', 0, 32))) refuse();
    this.#sent = true;
    return chunk;
  }

  incoming(chunk: Buffer): Buffer[] {
    if (this.#finished) refuse();
    // before the first command only an error line may come: a refusal of the connection itself
    const expected = this.#sent ? this.#expected : null;
    if (expected === null && chunk[0] !== MINUS && this.#queue.length === 0) refuse();
    if (this.#queue.length + chunk.length > MAX_INFO_BYTES + MAX_STATUS_LINE) throw new GuardError('response_too_large');
    this.#queue.append(chunk);
    const pending = this.#queue.peek();
    const size = this.#replySize(pending, expected);
    if (size === null) return [];
    // exactly one reply: nothing may follow it before the next command
    if (pending.length !== size) refuse();
    if (pending[0] === MINUS) this.#errorLine = pending.toString('utf8', 1, size - 2);
    if (expected === null) refuse();
    this.#expected = null;
    this.#sent = false;
    this.#finished = pending[0] === MINUS;
    return [this.#queue.take(size)];
  }

  // Length of the complete reply, null when more bytes are needed.
  #replySize(pending: Buffer, expected: ReplyKind | null): number | null {
    const type = pending[0];
    if (type !== MINUS && (expected === null || type !== (expected === 'status' ? PLUS : DOLLAR))) refuse();
    const limit = type === MINUS ? MAX_ERROR_LINE : type === PLUS ? MAX_STATUS_LINE : 16;
    const end = pending.indexOf(LF);
    if (end < 0) {
      if (pending.length > limit) throw new GuardError('response_too_large');
      return null;
    }
    if (end > limit) throw new GuardError('response_too_large');
    // a carriage return inside the line would end it earlier for the decoder than for us
    if (pending.indexOf(CR) !== end - 1) refuse();
    if (type !== DOLLAR) return end + 1;
    const digits = pending.toString('latin1', 1, end - 1);
    if (!/^(?:0|[1-9]\d{0,9})$/.test(digits)) refuse();
    const length = Number(digits);
    if (length > MAX_INFO_BYTES) throw new GuardError('response_too_large');
    const total = end + 1 + length + 2;
    if (pending.length < total) return null;
    if (pending[total - 2] !== CR || pending[total - 1] !== LF) refuse();
    return total;
  }
}
