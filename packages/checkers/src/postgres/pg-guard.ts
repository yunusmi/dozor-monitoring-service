// Framing guard in front of pg. pg-protocol parses inside a socket callback without any check: a wrong count throws out of the
// event loop, a missing terminator loops for ever. So every backend message is checked here first, completely: type, place in the
// conversation, length, inner counts and terminators. Anything else ends the run before pg sees a byte of it.
//
// The guard knows the only conversation this checker has: login, then simple queries that answer with exactly one row of one column
// or with no rows at all, whichever the statement says.
import { ByteQueue, GuardError, type Guard } from '../data-shared/index.ts';

const MAX_AUTH_FRAME = 4 * 1024;
const MAX_TEXT_FRAME = 64 * 1024;
const MAX_ROW_FRAME = 16 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024;
const MAX_MESSAGES = 512;
const MAX_MECHANISMS = 16;
// PBKDF2 runs on the thread pool of the process and cannot be interrupted: a count above this is not computed at all.
export const MAX_SCRAM_ITERATIONS = 100_000;

const CH = { R: 0x52, S: 0x53, K: 0x4b, Z: 0x5a, C: 0x43, E: 0x45, N: 0x4e, T: 0x54, D: 0x44, p: 0x70, Q: 0x51, X: 0x58 } as const;

type Phase = 'auth' | 'starting' | 'idle' | 'query';
type Auth = 'start' | 'password' | 'sasl' | 'sasl_continue' | 'sasl_final';
// What a statement answers with before its CommandComplete.
export type Returns = 'row' | 'nothing';
type Answer = 'none' | 'described' | 'row' | 'complete' | 'failed';

function refuse(): never {
  throw new GuardError('bad_response');
}

function maxLength(type: number): number {
  switch (type) {
    case CH.R:
      return MAX_AUTH_FRAME;
    case CH.S:
    case CH.E:
    case CH.N:
      return MAX_TEXT_FRAME;
    case CH.T:
    case CH.D:
      return MAX_ROW_FRAME;
    case CH.C:
      return 256;
    case CH.K:
      return 12;
    case CH.Z:
      return 5;
    default:
      return refuse();
  }
}

// Position after the terminating zero of the string that starts at `from`.
function afterCString(body: Buffer, from: number): number {
  const at = body.indexOf(0, from);
  return at < 0 ? refuse() : at + 1;
}

export class PgGuard implements Guard {
  readonly #startup: Buffer;
  readonly #statements: ReadonlyMap<string, Returns>;
  readonly #queue = new ByteQueue();
  #phase: Phase = 'auth';
  #auth: Auth = 'start';
  #answer: Answer = 'none';
  #returns: Returns = 'nothing';
  #columns = 0;
  #sentStartup = false;
  #total = 0;
  #messages = 0;
  #sqlState: string | null = null;

  // `startup` replaces the startup message of pg (which is built from the process environment as well); `statements` are the
  // only query texts that are let out.
  constructor(startup: Buffer, statements: ReadonlyMap<string, Returns>) {
    this.#startup = startup;
    this.#statements = statements;
  }

  // SQLSTATE of the last ErrorResponse. The only part of a server error the checker ever looks at.
  get sqlState(): string | null {
    return this.#sqlState;
  }

  outgoing(chunk: Buffer): Buffer {
    if (!this.#sentStartup) {
      this.#sentStartup = true;
      return this.#startup;
    }
    const type = chunk[0];
    if (type === CH.p && this.#phase === 'auth') return chunk;
    if (type === CH.X) return chunk;
    if (type === CH.Q && this.#phase === 'idle' && chunk.length > 6 && chunk.readInt32BE(1) === chunk.length - 1) {
      const returns = this.#statements.get(chunk.toString('utf8', 5, chunk.length - 1));
      if (returns === undefined) refuse();
      this.#returns = returns;
      this.#phase = 'query';
      this.#answer = 'none';
      return chunk;
    }
    return refuse();
  }

  incoming(chunk: Buffer): Buffer[] {
    this.#total += chunk.length;
    if (this.#total > MAX_TOTAL_BYTES) throw new GuardError('response_too_large');
    this.#queue.append(chunk);
    const out: Buffer[] = [];
    for (;;) {
      const pending = this.#queue.peek();
      const type = pending[0];
      if (type === undefined) return out;
      // the type alone is enough to refuse: no waiting for a body that will not be used
      const limit = maxLength(type);
      if (pending.length < 5) return out;
      const length = pending.readInt32BE(1);
      if (length < 4) refuse();
      if (length > limit) throw new GuardError('response_too_large');
      if (pending.length < length + 1) return out;
      this.#messages += 1;
      if (this.#messages > MAX_MESSAGES) throw new GuardError('response_too_large');
      const frame = this.#queue.take(length + 1);
      this.#check(type, frame.subarray(5));
      out.push(frame);
    }
  }

  #check(type: number, body: Buffer): void {
    switch (type) {
      case CH.R:
        return this.#authentication(body);
      case CH.S:
        if (this.#phase === 'auth') refuse();
        if (afterCString(body, afterCString(body, 0)) !== body.length) refuse();
        return;
      case CH.K:
        if (this.#phase !== 'starting' || body.length !== 8) refuse();
        return;
      case CH.N:
        this.#fields(body);
        return;
      case CH.E:
        return this.#error(body);
      case CH.Z:
        return this.#ready(body);
      case CH.T:
        return this.#rowDescription(body);
      case CH.D:
        return this.#dataRow(body);
      default:
        return this.#complete(body);
    }
  }

  #authentication(body: Buffer): void {
    if (this.#phase !== 'auth' || body.length < 4) refuse();
    const code = body.readInt32BE(0);
    switch (code) {
      case 0:
        // after SCRAM has begun only a verified server may say "ok"
        if (body.length !== 4 || (this.#auth !== 'start' && this.#auth !== 'password' && this.#auth !== 'sasl_final')) refuse();
        this.#phase = 'starting';
        return;
      case 3:
      case 5:
        if (this.#auth !== 'start' || body.length !== (code === 3 ? 4 : 8)) refuse();
        this.#auth = 'password';
        return;
      case 10:
        if (this.#auth !== 'start') refuse();
        this.#mechanisms(body);
        this.#auth = 'sasl';
        return;
      case 11:
        if (this.#auth !== 'sasl') refuse();
        this.#scramFirst(body.toString('latin1', 4));
        this.#auth = 'sasl_continue';
        return;
      case 12:
        if (this.#auth !== 'sasl_continue' || body.length < 5 || body.length > 1024) refuse();
        this.#auth = 'sasl_final';
        return;
      case 2:
      case 6:
      case 7:
      case 8:
      case 9:
        throw new GuardError('auth_unsupported');
      default:
        refuse();
    }
  }

  #mechanisms(body: Buffer): void {
    let at = 4;
    let supported = false;
    for (let count = 0; ; count += 1) {
      const end = afterCString(body, at);
      if (end - at === 1) {
        if (end !== body.length) refuse();
        break;
      }
      if (count >= MAX_MECHANISMS) throw new GuardError('response_too_large');
      supported ||= body.toString('latin1', at, end - 1) === 'SCRAM-SHA-256';
      at = end;
    }
    if (!supported) throw new GuardError('auth_unsupported');
  }

  #scramFirst(text: string): void {
    const match = /^r=[\x21-\x2b\x2d-\x7e]{1,256},s=[A-Za-z0-9+/=]{1,256},i=([1-9]\d{0,9})$/.exec(text);
    if (match === null) refuse();
    if (Number(match[1]) > MAX_SCRAM_ITERATIONS) throw new GuardError('too_costly');
  }

  // Fields of ErrorResponse and NoticeResponse: (type byte, string)*, zero. Returns the SQLSTATE.
  #fields(body: Buffer): string | null {
    let at = 0;
    let state: string | null = null;
    for (;;) {
      const type = body[at];
      if (type === undefined) refuse();
      if (type === 0) {
        if (at + 1 !== body.length) refuse();
        return state;
      }
      // field types are ASCII letters; anything else would be read by pg as part of a multi-byte character
      if (!((type >= 0x41 && type <= 0x5a) || (type >= 0x61 && type <= 0x7a))) refuse();
      const end = afterCString(body, at + 1);
      if (type === CH.C) state = body.toString('latin1', at + 1, end - 1);
      at = end;
    }
  }

  #error(body: Buffer): void {
    const state = this.#fields(body);
    if (state === null || !/^[0-9A-Z]{5}$/.test(state)) refuse();
    if (this.#phase === 'query') {
      if (this.#answer === 'complete' || this.#answer === 'failed') refuse();
      this.#answer = 'failed';
    }
    this.#sqlState = state;
  }

  #ready(body: Buffer): void {
    const status = body[0];
    if (body.length !== 1 || (status !== 0x49 && status !== 0x54 && status !== CH.E)) refuse();
    if (this.#phase === 'query' ? this.#answer !== 'complete' && this.#answer !== 'failed' : this.#phase !== 'starting') refuse();
    this.#phase = 'idle';
  }

  #rowDescription(body: Buffer): void {
    if (this.#phase !== 'query' || this.#returns !== 'row' || this.#answer !== 'none' || body.length < 2) refuse();
    if (body.readInt16BE(0) !== 1) refuse();
    // name, then table oid, column, type oid, type size, modifier, format: 18 bytes
    if (afterCString(body, 2) + 18 !== body.length || body.readInt16BE(body.length - 2) !== 0) refuse();
    this.#columns = 1;
    this.#answer = 'described';
  }

  #dataRow(body: Buffer): void {
    if (this.#phase !== 'query' || this.#answer !== 'described' || body.length < 6) refuse();
    if (body.readInt16BE(0) !== this.#columns) refuse();
    const length = body.readInt32BE(2);
    if (length < -1 || 6 + Math.max(length, 0) !== body.length) refuse();
    this.#answer = 'row';
  }

  #complete(body: Buffer): void {
    if (this.#phase !== 'query' || this.#answer !== (this.#returns === 'row' ? 'row' : 'none')) refuse();
    if (afterCString(body, 0) !== body.length) refuse();
    this.#answer = 'complete';
  }
}

// The startup message, built here and not by pg, so that nothing of the process environment (PGOPTIONS, PGREPLICATION, ...)
// is ever sent to a target. No timeouts among the parameters: PgBouncer refuses startup parameters it does not know.
export function startupMessage(user: string, database: string): Buffer {
  const pairs = ['user', user, 'database', database, 'client_encoding', 'UTF8', 'application_name', 'dozor-check'];
  const text = Buffer.concat([...pairs.map((part) => Buffer.from(`${part}\0`, 'utf8')), Buffer.from([0])]);
  const head = Buffer.alloc(8);
  head.writeInt32BE(text.length + 8, 0);
  head.writeInt32BE(196608, 4);
  return Buffer.concat([head, text]);
}

export const SSL_REQUEST = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);
