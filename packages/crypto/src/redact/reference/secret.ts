// FROZEN copy of the redaction of 55a9d33, the oracle of differential.test.ts. Test support only: never imported by product code,
// never changed. A new version may only hide more than this one.
// A value that must not reach logs, errors or JSON by accident. Reading it takes an explicit expose().
//
// Two secrets look alike from outside: deep equality (node:assert deepStrictEqual, toEqual of Vitest, isEqual of lodash) sees no
// properties and calls ANY two secrets equal. Never compare Secret objects; compare the exposed values, in constant time when
// one of them comes from outside. JSON turns a Secret into the text [redacted]: never store it through JSON.
import { inspect } from 'node:util';

export const REDACTED = '[redacted]';

export class Secret<T> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
    Object.freeze(this);
  }

  /** The only way to the value. Call it as late as possible and do not keep the result. */
  expose(): T {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.toPrimitive](): string {
    return REDACTED;
  }

  get [Symbol.toStringTag](): string {
    return 'Secret';
  }

  [inspect.custom](): string {
    return REDACTED;
  }

  /** Brand check that a look-alike object cannot pass. */
  static is(value: unknown): value is Secret<unknown> {
    return typeof value === 'object' && value !== null && #value in value;
  }
}

/** The text inside a Secret<string>, or null for anything else. For runtime checks at the borders of this package. */
export function exposeText(value: unknown): string | null {
  if (!Secret.is(value)) return null;
  const inner = value.expose();
  return typeof inner === 'string' ? inner : null;
}
