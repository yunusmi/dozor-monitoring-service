// A minimal ZIP writer (PKWARE APPNOTE 6.3, no ZIP64, deflate) for the export of a company: no dependency, only node:zlib. Each entry
// is fed as chunks through an asynchronous deflate stream in one pipeline (CRC and size counted on the way), so the uncompressed file is never held whole
// and the event loop is not blocked by compression. Only the compressed output is kept until `finish`. Names are UTF-8 (flag bit 11);
// times are written in UTC.
import type { Duplex } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw, inflateRawSync } from 'node:zlib';

const NAME = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const MAX_ENTRIES = 0xfffe;
const MAX_SIZE = 0xfffffffe;
const UTF8_NAMES = 0x0800;
const DEFLATE = 8;
const VERSION = 20;

function dosTime(at: Date): { time: number; date: number } {
  const year = Math.min(Math.max(at.getUTCFullYear(), 1980), 2107);
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

export type Chunks = Iterable<Buffer> | AsyncIterable<Buffer>;

interface Deflated {
  readonly compressed: Buffer;
  readonly size: number;
  readonly crc: number;
}

/** Makes the compressor of one entry; tests pass a failing one. */
export type Compressor = () => Duplex;

/**
 * Source, compressor and collector as one `pipeline`: an error of any of them (a failed read, zlib) rejects this call once and
 * destroys the others; nothing is left waiting or rejecting unhandled.
 */
async function deflate(chunks: Chunks, compressor: Compressor): Promise<Deflated> {
  let crc = 0;
  let size = 0;
  async function* counted(): AsyncGenerator<Buffer> {
    for await (const chunk of chunks) {
      crc = crc32(chunk, crc);
      size += chunk.length;
      if (size > MAX_SIZE) throw new RangeError('zip: entry too large');
      yield chunk;
    }
  }
  const out: Buffer[] = [];
  await pipeline(counted(), compressor(), async (compressed: AsyncIterable<Buffer>) => {
    for await (const chunk of compressed) out.push(chunk);
  });
  return { compressed: Buffer.concat(out), size, crc: crc >>> 0 };
}

export class ZipWriter {
  readonly #time: number;
  readonly #date: number;
  readonly #parts: Buffer[] = [];
  readonly #central: Buffer[] = [];
  readonly #names = new Set<string>();
  readonly #compressor: Compressor;
  #offset = 0;

  constructor(at: Date, compressor: Compressor = () => createDeflateRaw()) {
    ({ time: this.#time, date: this.#date } = dosTime(at));
    this.#compressor = compressor;
  }

  /** Bytes of the archive so far (compressed). */
  get size(): number {
    return this.#offset;
  }

  async add(name: string, chunks: Chunks): Promise<void> {
    if (this.#names.size >= MAX_ENTRIES) throw new RangeError('zip: too many entries');
    if (!NAME.test(name) || name.split('/').some((part) => part === '.' || part === '..') || this.#names.has(name)) {
      throw new RangeError('zip: invalid or repeated entry name');
    }
    this.#names.add(name);
    const encoded = Buffer.from(name, 'utf8');
    const { compressed, size, crc } = await deflate(chunks, this.#compressor);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(DEFLATE, 8);
    local.writeUInt16LE(this.#time, 10);
    local.writeUInt16LE(this.#date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(encoded.length, 26);
    local.writeUInt16LE(0, 28);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(VERSION, 4);
    header.writeUInt16LE(VERSION, 6);
    header.writeUInt16LE(UTF8_NAMES, 8);
    header.writeUInt16LE(DEFLATE, 10);
    header.writeUInt16LE(this.#time, 12);
    header.writeUInt16LE(this.#date, 14);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(size, 24);
    header.writeUInt16LE(encoded.length, 28);
    // extra, comment, disk, internal and external attributes: 0
    header.writeUInt32LE(this.#offset, 42);

    this.#parts.push(local, encoded, compressed);
    this.#central.push(header, encoded);
    this.#offset += local.length + encoded.length + compressed.length;
    if (this.#offset > MAX_SIZE) throw new RangeError('zip: archive too large');
  }

  finish(): Buffer {
    const directory = Buffer.concat(this.#central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.#names.size, 8);
    end.writeUInt16LE(this.#names.size, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(this.#offset, 16);
    return Buffer.concat([...this.#parts, directory, end]);
  }
}

export interface ZipEntry {
  /** A plain relative name: letters, digits, `.`, `_`, `-` and `/` between parts. */
  readonly name: string;
  readonly data: Buffer;
}

/** A whole archive of whole entries (small archives, tests). */
export async function zip(entries: readonly ZipEntry[], at: Date): Promise<Buffer> {
  const writer = new ZipWriter(at);
  for (const entry of entries) await writer.add(entry.name, [entry.data]);
  return writer.finish();
}

/** The entries of an archive made by this writer (tests, checking an export): names and inflated data, CRC checked. */
export function unzip(archive: Buffer): ZipEntry[] {
  const end = archive.length - 22;
  if (end < 0 || archive.readUInt32LE(end) !== 0x06054b50) throw new RangeError('unzip: no end of central directory');
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (archive.readUInt32LE(at) !== 0x02014b50) throw new RangeError('unzip: bad central header');
    const crc = archive.readUInt32LE(at + 16);
    const size = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const extra = archive.readUInt16LE(at + 30);
    const comment = archive.readUInt16LE(at + 32);
    const local = archive.readUInt32LE(at + 42);
    const name = archive.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = inflateRawSync(archive.subarray(start, start + size));
    if ((crc32(data) >>> 0) !== crc) throw new RangeError('unzip: crc mismatch');
    entries.push({ name, data });
    at += 46 + nameLength + extra + comment;
  }
  return entries;
}
