import { inspect } from 'node:util';

const MASK = '[secret]';

/**
 * A value that must never reach a log, an error or a serialised object. Printing, string conversion, JSON and `util.inspect`
 * all give a mask; the only way to the value is `reveal()`, which only the transport calls.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    if (typeof value !== 'string') throw new TypeError('A secret holds a string');
    this.#value = value;
    Object.freeze(this);
  }

  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return MASK;
  }

  toJSON(): string {
    return MASK;
  }

  [Symbol.toPrimitive](): string {
    return MASK;
  }

  [inspect.custom](): string {
    return MASK;
  }
}

export function secret(value: string): Secret {
  return new Secret(value);
}
