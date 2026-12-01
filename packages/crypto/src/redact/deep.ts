// Redaction of structured values for logs. The result is a plain copy safe for JSON.stringify.
// No code of the value runs: no getters, no toJSON, no iterators, no proxy traps.
import { types } from 'node:util';
import { isHarmlessCode, keyRule } from './keys.ts';
import { REDACTED, Secret } from './secret.ts';
import { MAX_TEXT_LENGTH, redactText, TRUNCATED } from './text.ts';

export interface RedactOptions {
  /** Exact names that are safe although they look sensitive, for example `secretId`. Their values are still scanned. */
  readonly allowKeys?: readonly string[];
  readonly maxDepth?: number;
  /** Entries of one object, array, map or set. */
  readonly maxEntries?: number;
  /** Values of the whole tree. */
  readonly maxNodes?: number;
  /** Characters of one string, after redaction. */
  readonly maxString?: number;
}

export type Redactor = (value: unknown) => unknown;

interface Limits {
  readonly allowKeys: ReadonlySet<string>;
  readonly maxDepth: number;
  readonly maxEntries: number;
  readonly maxNodes: number;
  readonly maxString: number;
}

interface State {
  readonly ancestors: Set<object>;
  nodes: number;
  /** Characters scanned so far. */
  chars: number;
}

/** Characters of all strings of one value: the time of a call is bounded by this. */
const MAX_SCANNED_CHARS = 262_144;
const MAX_KEY_CHARS = 128;
const UNSERIALIZABLE = '[unserializable]';
/** Keys of `{name: 'Authorization', value: '...'}` and `{k: 'Authorization', v: '...'}` (headers of checks). */
const NAME_KEYS = ['name', 'key', 'k', 'header'] as const;
const VALUE_KEYS: ReadonlySet<string> = new Set(['value', 'values', 'v', 'val']);

function limit(name: string, value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) throw new RangeError(`${name} must be an integer from 1 to ${max}`);
  return value;
}

/** Newer V8 has `stack` as an accessor of its own, one function for all errors: the only getter that is called. */
const NATIVE_STACK = Object.getOwnPropertyDescriptor(new Error('probe'), 'stack');

/** The own data property; an accessor is reported, not called. */
function ownData(target: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  if (descriptor === undefined) return undefined;
  if ('value' in descriptor) return descriptor.value as unknown;
  const isNativeStack = descriptor.get !== undefined && descriptor.get === NATIVE_STACK?.get;
  return isNativeStack ? Reflect.get(target, key) : '[getter]';
}

/** A string property of the object or of its prototypes (Error.prototype.name), without calling accessors. */
function inheritedString(target: object, key: string): string | undefined {
  let current: object | null = target;
  for (let i = 0; current !== null && !types.isProxy(current) && i < 8; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor !== undefined) return typeof descriptor.value === 'string' ? descriptor.value : undefined;
    current = Object.getPrototypeOf(current) as object | null;
  }
  return undefined;
}

function cut(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + TRUNCATED : text;
}

function scan(text: string, max: number, state: State): string {
  state.chars += Math.min(text.length, MAX_TEXT_LENGTH);
  return state.chars > MAX_SCANNED_CHARS ? TRUNCATED : cut(redactText(text), max);
}

function shownKey(key: string, state: State): string {
  return key.length > MAX_KEY_CHARS ? TRUNCATED : scan(key, MAX_KEY_CHARS, state);
}

/** defineProperty, so that a key such as `__proto__` is only a key. */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function redactCode(value: unknown): boolean {
  if (typeof value === 'number' || typeof value === 'bigint') return !isHarmlessCode(String(value));
  // Structures are scanned as usual, plain text is hidden unless it looks like an error code.
  return typeof value === 'string' && !isHarmlessCode(value);
}

/** A value without content cannot leak anything and says whether a secret is set. */
function isContentless(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'boolean';
}

function redactEntry(key: string, value: unknown, depth: number, limits: Limits, state: State): unknown {
  if (!limits.allowKeys.has(key) && !isContentless(value)) {
    const rule = keyRule(key);
    if (rule === 'secret' || (rule === 'code' && redactCode(value))) return REDACTED;
    if (key.toLowerCase() === 'codes' && Array.isArray(value)) return REDACTED;
  }
  return walk(value, depth, limits, state);
}

/** One word only: a sentence of a log call (`['password reset sent', {...}]`) is not a name. */
function announcesSecret(value: unknown): boolean {
  return typeof value === 'string' && /^\S{1,64}$/.test(value) && keyRule(value.replace(/^-{1,2}/, '')) === 'secret';
}

/** `allowKeys` does not apply here: a header list has no keys of its own. */
function namesSecret(target: object): boolean {
  return NAME_KEYS.some((key) => {
    const name = ownData(target, key);
    return typeof name === 'string' && keyRule(name) === 'secret';
  });
}

function redactObject(target: object, depth: number, limits: Limits, state: State, extra: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const hidesValue = namesSecret(target);
  const keys = [...new Set([...extra, ...Object.keys(target)])];
  for (const key of keys.slice(0, limits.maxEntries)) {
    const value = ownData(target, key);
    const hidden = hidesValue && VALUE_KEYS.has(key.toLowerCase()) && !isContentless(value);
    put(out, shownKey(key, state), hidden ? REDACTED : redactEntry(key, value, depth, limits, state));
  }
  if (keys.length > limits.maxEntries) put(out, TRUNCATED, keys.length - limits.maxEntries);
  return out;
}

function redactError(error: object, depth: number, limits: Limits, state: State): Record<string, unknown> {
  const own = ['message', 'stack', 'cause', 'errors'].filter((key) => Object.hasOwn(error, key));
  const out: Record<string, unknown> = {};
  put(out, 'name', scan(inheritedString(error, 'name') ?? 'Error', MAX_KEY_CHARS, state));
  for (const [key, value] of Object.entries(redactObject(error, depth, limits, state, own))) put(out, key, value);
  return out;
}

/** An element after a name is its value: `['--password', 'x']`, rawHeaders `['Cookie', 'x', ...]`, `[['token', 'x']]`. */
function redactArray(target: readonly unknown[], depth: number, limits: Limits, state: State): unknown[] {
  const out: unknown[] = [];
  let afterName = false;
  for (let i = 0; i < Math.min(target.length, limits.maxEntries); i += 1) {
    const value = ownData(target, String(i)) ?? null;
    out.push(afterName && !isContentless(value) ? REDACTED : walk(value, depth, limits, state));
    afterName = !afterName && announcesSecret(value);
  }
  if (target.length > limits.maxEntries) out.push(`${TRUNCATED} ${target.length - limits.maxEntries}`);
  return out;
}

/** Map as a list of pairs, set as a list. The intrinsic iterators are used, not those of the instance. */
function redactCollection(target: object, depth: number, limits: Limits, state: State): unknown[] {
  const out: unknown[] = [];
  const rest = (size: number): void => {
    if (size > limits.maxEntries) out.push(`${TRUNCATED} ${size - limits.maxEntries}`);
  };
  if (types.isMap(target)) {
    let count = 0;
    Map.prototype.forEach.call(target, () => (count += 1));
    for (const [key, value] of Map.prototype.entries.call(target) as IterableIterator<[unknown, unknown]>) {
      if (out.length >= limits.maxEntries) break;
      const shown = walk(key, depth, limits, state);
      out.push([shown, typeof key === 'string' ? redactEntry(key, value, depth, limits, state) : walk(value, depth, limits, state)]);
    }
    rest(count);
  } else {
    let count = 0;
    Set.prototype.forEach.call(target, () => (count += 1));
    for (const value of Set.prototype.values.call(target) as IterableIterator<unknown>) {
      if (out.length >= limits.maxEntries) break;
      out.push(walk(value, depth, limits, state));
    }
    rest(count);
  }
  return out;
}

/** Objects whose content is not in their own properties. Undefined: an ordinary object. */
function redactSpecial(target: object, limits: Limits, state: State): string | undefined {
  if (types.isProxy(target)) return '[proxy]';
  if (Secret.is(target)) return REDACTED;
  if (types.isAnyArrayBuffer(target)) return `[binary ${target.byteLength} bytes]`;
  if (ArrayBuffer.isView(target)) return `[binary ${target.byteLength} bytes]`;
  if (types.isBoxedPrimitive(target)) return '[boxed]';
  if (types.isRegExp(target)) return '[regexp]';
  if (types.isDate(target)) {
    const time = Date.prototype.getTime.call(target);
    return Number.isNaN(time) ? '[invalid date]' : new Date(time).toISOString();
  }
  // Not instanceof: it would run the traps of a proxy in the prototype chain.
  if (Object.getPrototypeOf(target) === URL.prototype) {
    // The intrinsic getter: an own `href` of the instance is not trusted.
    const href: unknown = Reflect.get(URL.prototype, 'href', target);
    return typeof href === 'string' ? scan(href, limits.maxString, state) : '[url]';
  }
  return undefined;
}

function walk(value: unknown, depth: number, limits: Limits, state: State): unknown {
  state.nodes += 1;
  if (state.nodes > limits.maxNodes) return TRUNCATED;
  switch (typeof value) {
    case 'string':
      return scan(value, limits.maxString, state);
    case 'bigint':
      return String(value);
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
    case 'undefined':
      return value;
    case 'symbol':
      return '[symbol]';
    case 'function':
      return '[function]';
    default:
  }
  if (value === null || typeof value !== 'object') return null;
  const special = redactSpecial(value, limits, state);
  if (special !== undefined) return special;
  if (state.ancestors.has(value)) return '[circular]';
  if (depth >= limits.maxDepth) return TRUNCATED;
  state.ancestors.add(value);
  const result = Array.isArray(value)
    ? redactArray(value, depth + 1, limits, state)
    : types.isMap(value) || types.isSet(value)
      ? redactCollection(value, depth + 1, limits, state)
      : types.isNativeError(value)
        ? redactError(value, depth + 1, limits, state)
        : redactObject(value, depth + 1, limits, state, []);
  state.ancestors.delete(value);
  return result;
}

/** Wrong options throw here, at start-up; the returned function never throws. */
export function createRedactor(options: RedactOptions = {}): Redactor {
  const limits: Limits = {
    allowKeys: new Set(options.allowKeys ?? []),
    maxDepth: limit('maxDepth', options.maxDepth, 8, 32),
    maxEntries: limit('maxEntries', options.maxEntries, 100, 10_000),
    maxNodes: limit('maxNodes', options.maxNodes, 2_000, 100_000),
    maxString: limit('maxString', options.maxString, 8_192, 65_536),
  };
  return (value) => {
    try {
      return walk(value, 0, limits, { ancestors: new Set(), nodes: 0, chars: 0 });
    } catch {
      // Logging must not break the caller, and the error could quote the value. The marker is the report.
      return UNSERIALIZABLE;
    }
  };
}

export const redact: Redactor = createRedactor();
