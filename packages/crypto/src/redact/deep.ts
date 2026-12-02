// Redaction of structured values for logs. The result is a plain copy safe for JSON.stringify.
// No code of the value runs: no getters, no toJSON, no iterators, no proxy traps.
import { types } from 'node:util';
import { databaseShape, fieldAction, redactSql } from './database.ts';
import { isHarmlessCode, keyRule, nameRule, pairRole, passwordOptions, type KeyRule } from './keys.ts';
import { REDACTED, Secret } from './secret.ts';
import { MAX_TEXT_LENGTH, redactTextMetered, TRUNCATED } from './text.ts';
import { lastPemEvent } from './values.ts';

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
  /** Characters scanned and character visits made so far. */
  chars: number;
  steps: number;
  /** Above zero inside an error: the reserve may be used. */
  errors: number;
}

/** Bounds of one call over all its strings: the time of a call follows from them. */
export const MAX_SCANNED_CHARS = 65_536;
export const MAX_STEPS = 6_000_000;
/** Kept back for errors: the reason of a log record must survive whatever else is in it. */
export const RESERVE_CHARS = 32_768;
export const RESERVE_STEPS = 2_000_000;
/** One string of an error paid from the reserve may take at most this: ordinary text of 2 KiB needs far less, so about thirty strings fit. */
const RESERVE_STRING_STEPS = 65_536;
const RESERVE_NODES = 64;
/** Message and stack fit into the reserve. */
const MAX_ERROR_TEXT = 8_192;
/** A text of an error paid from the reserve: one error may not take the reserve of the others. */
const RESERVE_ERROR_TEXT = 2_048;
const MAX_KEY_CHARS = 128;
const UNSERIALIZABLE = '[unserializable]';
const MODEL = '[model]';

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
  const isInError = state.errors > 0;
  const isFromReserve = state.chars + MAX_ERROR_TEXT > MAX_SCANNED_CHARS - RESERVE_CHARS;
  const errorText = isFromReserve ? RESERVE_ERROR_TEXT : MAX_ERROR_TEXT;
  const length = Math.min(text.length, isInError ? errorText : MAX_TEXT_LENGTH);
  const maxChars = MAX_SCANNED_CHARS - (isInError ? 0 : RESERVE_CHARS);
  const maxSteps = MAX_STEPS - (isInError ? 0 : RESERVE_STEPS);
  if (state.chars + length > maxChars || state.steps >= maxSteps) return TRUNCATED;
  state.chars += length;
  // A string may not cost more than what is left of its part of the budget: the reserve stays for the errors.
  const isStepsFromReserve = isInError && state.steps >= MAX_STEPS - RESERVE_STEPS;
  const share = Math.min(maxSteps - state.steps, isStepsFromReserve ? RESERVE_STRING_STEPS : Number.POSITIVE_INFINITY);
  const result = redactTextMetered(text, length, share);
  state.steps += result.steps;
  return cut(result.text, max);
}

/** Work outside the text redaction that is paid from the same budget: false when it cannot be paid. */
function pay(state: State, steps: number): boolean {
  const maxSteps = MAX_STEPS - (state.errors > 0 ? 0 : RESERVE_STEPS);
  if (state.steps + steps > maxSteps) return false;
  state.steps += steps;
  return true;
}

/** A name that cannot hold a secret: short, or only letters. It costs nothing, so that a large record keeps its structure. */
function isPlainKey(key: string): boolean {
  return /^(?:[A-Za-z0-9_$-]{1,12}|[A-Za-z][A-Za-z_]{0,31})$/.test(key);
}

function shownKey(key: string, state: State): string {
  if (isPlainKey(key)) return key;
  return key.length > MAX_KEY_CHARS ? TRUNCATED : scan(key, MAX_KEY_CHARS, state);
}

/** defineProperty, so that a key such as `__proto__` is only a key. */
function put(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

/** Strings and numbers that are not an error code; a list of codes goes as a whole, objects are scanned as usual. */
function redactCode(value: unknown): boolean {
  if (typeof value === 'number' || typeof value === 'bigint') return !isHarmlessCode(String(value));
  if (typeof value === 'string') return !isHarmlessCode(value);
  if (types.isProxy(value)) return true;
  return Array.isArray(value) || types.isMap(value) || types.isSet(value);
}

/** A value without content cannot leak anything and says whether a secret is set. */
function isContentless(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'boolean';
}

function hides(rule: KeyRule, value: unknown): boolean {
  return !isContentless(value) && (rule === 'secret' || (rule === 'code' && redactCode(value)));
}

function redactEntry(key: string, value: unknown, depth: number, limits: Limits, state: State): unknown {
  if (!limits.allowKeys.has(key) && hides(keyRule(key), value)) return REDACTED;
  return walk(value, depth, limits, state, key);
}

/** The rule of an element that names the next one. One word only: a sentence of a log call (`['password reset sent', {...}]`) is not a name. */
function elementRule(value: unknown): KeyRule {
  return typeof value === 'string' && /^\S{1,64}$/.test(value) ? nameRule(value) : 'plain';
}

/** `allowKeys` does not apply here: a header list has no keys of its own. */
function pairRule(target: object, keys: readonly string[]): KeyRule {
  let rule: KeyRule = 'plain';
  for (const key of keys) {
    const value = pairRole(key) === 'name' ? ownData(target, key) : undefined;
    // A path of a validation issue (`["user", "password"]`) names the field by its last part.
    const name = Array.isArray(value) ? (value.at(-1) as unknown) : value;
    // A path of a URL (`/api/v1/secrets`) is not the name of a field.
    if (typeof name !== 'string' || name.startsWith('/')) continue;
    const found = nameRule(name);
    if (found === 'secret') return found;
    if (found === 'code') rule = found;
  }
  return rule;
}

/**
 * Private keys kept as lines: the strings between the BEGIN and the END line of one container. Without an END everything after
 * BEGIN is hidden, without a BEGIN everything before END.
 */
function pemMask(values: readonly unknown[], state: State): readonly boolean[] {
  const mask = values.map(() => false);
  // Could be a line of a key: base64, an empty line, or a header line of an encrypted PEM (`Proc-Type: 4,ENCRYPTED`).
  const isKeyLine = (value: unknown): boolean =>
    typeof value === 'string' && value.length <= 4096 && (/^\s*[A-Za-z0-9+/]*={0,2}\s*$/.test(value) || /^(?:Proc-Type|DEK-Info|Comment): /.test(value));
  // Is a line of a key without an END to prove it: long, or with a character that words do not have. `note` is not.
  const isSureKeyLine = (value: string): boolean =>
    /^(?:Proc-Type|DEK-Info|Comment): /.test(value) || ((value.trim().length >= 16 || /[0-9+/=]/.test(value)) && isKeyLine(value));
  let open = false;
  /** Lines after a BEGIN that are hidden only if an END follows. */
  let pending: number[] = [];
  for (const [index, value] of values.entries()) {
    if (typeof value !== 'string') continue;
    // Only lines of key material follow a BEGIN: a BEGIN in a field of its own cannot hide the fields after it.
    open &&= isKeyLine(value) || value.includes('-----END');
    if (!open) pending = [];
    if (open && !value.includes('-----END') && !isSureKeyLine(value)) pending.push(index);
    else mask[index] = open;
    if (!value.includes('PRIVATE KEY')) continue;
    const text = value.slice(0, MAX_TEXT_LENGTH);
    if (!pay(state, text.length)) {
      mask[index] = true;
      continue;
    }
    const event = lastPemEvent(text);
    if (event === 'begin') open = true;
    if (event === 'end') {
      for (const line of pending) mask[line] = true;
      pending = [];
      if (!open && !value.includes('-----BEGIN')) {
        // The lines of key material right before an END without a BEGIN.
        for (let i = index - 1; i >= 0 && isKeyLine(values[i]); i -= 1) mask[i] = true;
      }
      open = false;
    }
  }
  return mask;
}

/** `{type: 'Buffer', data: [...]}`: a Buffer after JSON.parse. */
function isSerializedBuffer(target: object): boolean {
  return ownData(target, 'type') === 'Buffer' && Array.isArray(ownData(target, 'data'));
}

function redactObject(
  target: object, depth: number, limits: Limits, state: State, parentKey: string, isError: boolean,
): Record<string, unknown> | string {
  const shape = databaseShape(target, parentKey, isError, ownData);
  if (shape.isModel) return MODEL;
  if (isSerializedBuffer(target)) return '[binary]';
  const out: Record<string, unknown> = {};
  const extra = isError ? ['message', 'stack', 'cause', 'errors'].filter((key) => Object.hasOwn(target, key)) : [];
  const all = [...new Set([...extra, ...Object.keys(target)])];
  const keys = all.slice(0, limits.maxEntries);
  const values = keys.map((key) => ownData(target, key));
  const rule = pairRule(target, keys);
  const pem = pemMask(values, state);
  for (const [index, key] of keys.entries()) {
    const value = values[index];
    const isObject = typeof value === 'object' && value !== null && !types.isProxy(value);
    const action = fieldAction(key, shape, { isObject, isList: isObject && Array.isArray(value), text: value });
    let shown: unknown;
    if (pem[index] === true || (pairRole(key) === 'value' && hides(rule, value))) shown = REDACTED;
    else if (action === 'hide' && !isContentless(value)) shown = REDACTED;
    else if (action === 'sql' && typeof value === 'string') shown = sqlOf(value, limits, state);
    else if (action === 'values-only' && isObject) shown = hiddenValues(value, limits, state);
    else shown = redactEntry(key, value, depth, limits, state);
    put(out, shownKey(key, state), shown);
  }
  if (all.length > limits.maxEntries) put(out, TRUNCATED, all.length - limits.maxEntries);
  return out;
}

function sqlOf(value: string, limits: Limits, state: State): string {
  const sql = value.slice(0, MAX_TEXT_LENGTH);
  return pay(state, sql.length * 4) ? scan(redactSql(sql), limits.maxString, state) : TRUNCATED;
}

/** The names of the colliding fields without their values. */
function hiddenValues(target: object, limits: Limits, state: State): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(target).slice(0, limits.maxEntries)) put(out, shownKey(key, state), REDACTED);
  return out;
}

/** Message and name of a DOMException (AbortError) are getters of the prototype; null for any other object. */
function domException(target: object): { readonly name: unknown; readonly message: unknown } | null {
  let current: object | null = target;
  for (let i = 0; current !== DOMException.prototype; i += 1) {
    if (current === null || types.isProxy(current) || i >= 8) return null;
    current = Object.getPrototypeOf(current) as object | null;
  }
  try {
    return { name: Reflect.get(DOMException.prototype, 'name', target), message: Reflect.get(DOMException.prototype, 'message', target) };
  } catch {
    // The intrinsic getters refuse an object that only inherits from the prototype: it is shown as an ordinary object.
    return null;
  }
}

function redactError(error: object, depth: number, limits: Limits, state: State, parentKey: string): Record<string, unknown> | string {
  state.errors += 1;
  const out = errorFields(error, depth, limits, state, parentKey);
  state.errors -= 1;
  return out;
}

function errorFields(error: object, depth: number, limits: Limits, state: State, parentKey: string): Record<string, unknown> | string {
  const fields = redactObject(error, depth, limits, state, parentKey, true);
  if (typeof fields === 'string') return fields;
  const dom = domException(error);
  const out: Record<string, unknown> = {};
  const name = dom === null ? (inheritedString(error, 'name') ?? 'Error') : dom.name;
  put(out, 'name', typeof name === 'string' ? shownKey(name, state) : 'Error');
  if (dom !== null && typeof dom.message === 'string') put(out, 'message', scan(dom.message, limits.maxString, state));
  for (const [key, value] of Object.entries(fields)) put(out, key, value);
  return out;
}

/** An element after a name is its value: `['--password', 'x']`, rawHeaders `['Cookie', 'x', ...]`, `[['token', 'x']]`, `['curl', '-u', 'a:b']`. */
function redactArray(target: readonly unknown[], depth: number, limits: Limits, state: State, parentKey: string): unknown[] {
  const out: unknown[] = [];
  const values = Array.from({ length: Math.min(target.length, limits.maxEntries) }, (_, i) => ownData(target, String(i)) ?? null);
  const pem = pemMask(values, state);
  const [first] = values;
  const options = typeof first === 'string' && first.length < 256 ? passwordOptions(first) : [];
  let rule: KeyRule = 'plain';
  for (const [index, value] of values.entries()) {
    const text = typeof value === 'string' ? value : '';
    const isOptionValue = options.some((option) => values[index - 1] === option || (text.startsWith(option) && text.length > option.length));
    // `-u name:value` of any command.
    const isUser = text.includes(':') && ['-u', '-U', '--user', '--proxy-user'].some((option) => values[index - 1] === option);
    const isHidden = hides(rule, value) || pem[index] === true || isUser || (isOptionValue && !isContentless(value));
    out.push(isHidden ? REDACTED : walk(value, depth, limits, state, parentKey));
    rule = rule === 'plain' ? elementRule(value) : 'plain';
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
    const entries: [unknown, unknown][] = [];
    for (const entry of Map.prototype.entries.call(target) as IterableIterator<[unknown, unknown]>) {
      if (entries.length >= limits.maxEntries) break;
      entries.push(entry);
    }
    const pem = pemMask(entries.map(([, value]) => value), state);
    for (const [index, [key, value]] of entries.entries()) {
      const shown = walk(key, depth, limits, state);
      if (pem[index] === true) out.push([shown, REDACTED]);
      else out.push([shown, typeof key === 'string' ? redactEntry(key, value, depth, limits, state) : walk(value, depth, limits, state)]);
    }
    rest(count);
  } else {
    let count = 0;
    Set.prototype.forEach.call(target, () => (count += 1));
    const values: unknown[] = [];
    for (const value of Set.prototype.values.call(target) as IterableIterator<unknown>) {
      if (values.length >= limits.maxEntries) break;
      values.push(value);
    }
    const pem = pemMask(values, state);
    for (const [index, value] of values.entries()) out.push(pem[index] === true ? REDACTED : walk(value, depth, limits, state));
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

function walk(value: unknown, depth: number, limits: Limits, state: State, parentKey = ''): unknown {
  // Numbers and flags are free: they hold no secrets and their number is bounded by the containers around them.
  switch (typeof value) {
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
    case 'undefined':
      return value;
    case 'bigint':
      return value > -(2n ** 64n) && value < 2n ** 64n ? String(value) : '[bigint]';
    default:
  }
  if (value === null) return null;
  const isError = state.errors > 0 || types.isNativeError(value);
  state.nodes += 1;
  if (state.nodes > limits.maxNodes + (isError ? RESERVE_NODES : 0)) return TRUNCATED;
  switch (typeof value) {
    case 'string':
      return scan(value, limits.maxString, state);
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
    ? redactArray(value, depth + 1, limits, state, parentKey)
    : types.isMap(value) || types.isSet(value)
      ? redactCollection(value, depth + 1, limits, state)
      : types.isNativeError(value) || domException(value) !== null
        ? redactError(value, depth + 1, limits, state, parentKey)
        : redactObject(value, depth + 1, limits, state, parentKey, false);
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
      return walk(value, 0, limits, { ancestors: new Set(), nodes: 0, chars: 0, steps: 0, errors: 0 });
    } catch {
      // Logging must not break the caller, and the error could quote the value. The marker is the report.
      return UNSERIALIZABLE;
    }
  };
}

export const redact: Redactor = createRedactor();
