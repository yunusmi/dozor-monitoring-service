// A value that must not reach logs, errors or JSON by accident. Reading it takes an explicit expose().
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
