// Encoding helpers shared by the topics. Not reachable from outside: the package exports only src/<topic>/index.ts.
import { timingSafeEqual } from 'node:crypto';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** UTF-8 bytes (a fresh Buffer; wiping it with fill(0) is best-effort only, the source string stays in memory), or null for a string with lone surrogates: those become U+FFFD and different strings would collide. */
export function utf8Bytes(text: string): Buffer | null {
  const bytes = Buffer.from(text, 'utf8');
  return bytes.toString('utf8') === text ? bytes : null;
}

/** The 16 bytes of a UUID, so the letter case does not matter. Null for anything else and for the nil UUID. */
export function uuidBytes(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !UUID.test(value)) return null;
  const bytes = Buffer.from(value.replaceAll('-', ''), 'hex');
  return bytes.every((byte) => byte === 0) ? null : bytes;
}

/** Length-prefixed fields (uint32 big endian): no value can imitate a border between two fields. */
export function encodeFields(fields: readonly Uint8Array[]): Buffer {
  return Buffer.concat(
    fields.flatMap((field) => {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(field.length);
      return [length, field];
    }),
  );
}

/** Constant time for equal lengths; the length itself is not a secret anywhere in this package. */
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Big-endian number in base62, left-padded to `width` characters. */
export function base62(bytes: Uint8Array, width: number): string {
  let rest = BigInt(`0x${Buffer.from(bytes).toString('hex')}`);
  let out = '';
  while (rest > 0n) {
    out = BASE62.charAt(Number(rest % 62n)) + out;
    rest /= 62n;
  }
  return out.padStart(width, BASE62.charAt(0));
}
