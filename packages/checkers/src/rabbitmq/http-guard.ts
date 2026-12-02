// Guard in front of node:http: one request, one final response per connection. The head is complete, small and unambiguous before
// the HTTP parser sees it, and the bytes of the whole response are capped while they arrive (chunk framing, extensions and trailers included).
import { ByteQueue, GuardError, type Guard } from '../data-shared/index.ts';

export const MAX_HEAD_BYTES = 16 * 1024;
const MAX_HEADERS = 64;
const MAX_STATUS_LINE = 256;
// what chunked framing may cost on top of the body
const FRAMING_ALLOWANCE = 64 * 1024;

const STATUS_LINE = /^HTTP\/1\.[01] ([2-5]\d\d)(?: [\x20-\x7e]{0,200})?$/;
const HEADER_LINE = /^([A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}):([\x20-\x7e\x80-\xff\t]*)$/;

function refuse(): never {
  throw new GuardError('bad_response');
}

// What the guard reads must be what the HTTP parser behind it reads. llhttp skips spaces and tabs before a value and only spaces
// after it: for "chunked" with a tab at the end it takes the body to last until the connection closes. String.trim would also
// take a no-break space (0xa0). A loop, because a regular expression for the end is quadratic.
function trimBlanks(text: string): string {
  let from = 0;
  let to = text.length;
  while (from < to && (text[from] === ' ' || text[from] === '\t')) from += 1;
  while (to > from && text[to - 1] === ' ') to -= 1;
  return text.slice(from, to);
}

export class HttpGuard implements Guard {
  readonly #maxBody: number;
  readonly #maxBytes: number;
  readonly #head = new ByteQueue();
  #headDone = false;
  #status: number | null = null;
  #oversized: 'head' | 'body' | null = null;
  #total = 0;

  constructor(maxBodyBytes: number) {
    this.#maxBody = maxBodyBytes;
    this.#maxBytes = maxBodyBytes + MAX_HEAD_BYTES + FRAMING_ALLOWANCE;
  }

  // Status of the answer as soon as its line is there, also when the rest is refused.
  get status(): number | null {
    return this.#status;
  }

  // What was larger than allowed, null when nothing was.
  get oversized(): 'head' | 'body' | null {
    return this.#oversized;
  }

  #tooLarge(what: 'head' | 'body'): never {
    this.#oversized = what;
    throw new GuardError('response_too_large');
  }

  outgoing(chunk: Buffer): Buffer {
    return chunk;
  }

  incoming(chunk: Buffer): Buffer[] {
    this.#total += chunk.length;
    if (this.#headDone) return this.#total > this.#maxBytes ? this.#tooLarge('body') : [chunk];
    this.#head.append(chunk);
    const pending = this.#head.peek();
    this.#readStatus(pending);
    const end = pending.subarray(0, MAX_HEAD_BYTES + 4).indexOf('\r\n\r\n');
    if (end < 0) {
      // no need to wait for the end of something that does not begin like an answer
      if (!'HTTP/1.'.startsWith(pending.toString('latin1', 0, 7))) refuse();
      if (pending.length > MAX_HEAD_BYTES) this.#tooLarge('head');
      return [];
    }
    this.#checkHead(pending.toString('latin1', 0, end));
    this.#headDone = true;
    if (this.#total > this.#maxBytes) this.#tooLarge('body');
    return [this.#head.take(pending.length)];
  }

  #readStatus(pending: Buffer): void {
    if (this.#status !== null) return;
    const end = pending.subarray(0, MAX_STATUS_LINE + 2).indexOf('\r\n');
    const code = end < 0 ? undefined : STATUS_LINE.exec(pending.toString('latin1', 0, end))?.[1];
    if (code !== undefined) this.#status = Number(code);
  }

  #checkHead(head: string): void {
    const [status = '', ...lines] = head.split('\r\n');
    // 1xx answers, upgrades and other protocols have no place here
    const code = STATUS_LINE.exec(status)?.[1];
    if (code === undefined) refuse();
    if (lines.length > MAX_HEADERS) this.#tooLarge('head');
    const seen = new Map<string, string>();
    for (const line of lines) {
      const match = HEADER_LINE.exec(line);
      if (match === null) refuse();
      const name = (match[1] ?? '').toLowerCase();
      if (name === 'content-length' || name === 'transfer-encoding' || name === 'content-encoding' || name === 'upgrade') {
        if (seen.has(name)) refuse();
        seen.set(name, trimBlanks(match[2] ?? '').toLowerCase());
      }
    }
    const length = seen.get('content-length');
    const transfer = seen.get('transfer-encoding');
    const encoding = seen.get('content-encoding');
    if (length !== undefined && !/^\d{1,12}$/.test(length)) refuse();
    if (transfer !== undefined && transfer !== 'chunked') refuse();
    // two lengths of the same body: nobody can say where it ends
    if (length !== undefined && transfer !== undefined) refuse();
    // a body that lasts until the connection closes cannot be told from a truncated one (the broker never sends it)
    if (length === undefined && transfer === undefined && code !== '204' && code !== '304') refuse();
    if (encoding !== undefined && encoding !== 'identity') refuse();
    if (seen.has('upgrade')) refuse();
    if (length !== undefined && Number(length) > this.#maxBody) this.#tooLarge('body');
  }
}
