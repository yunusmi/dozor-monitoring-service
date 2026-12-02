/**
 * Collects received bytes up to a limit. Chunks are copied into one buffer that grows geometrically: a peer that sends
 * one byte at a time must not make this process keep millions of Buffer objects.
 */
export class ByteSink {
  private readonly max: number;
  private buffer: Buffer;
  private used = 0;

  constructor(max: number) {
    this.max = max;
    this.buffer = Buffer.allocUnsafe(Math.min(max, 16_384));
  }

  get length(): number {
    return this.used;
  }

  /** false: the limit would be exceeded, nothing was added. */
  push(chunk: Buffer): boolean {
    const needed = this.used + chunk.length;
    if (needed > this.max) return false;
    if (needed > this.buffer.length) {
      const grown = Buffer.allocUnsafe(Math.min(this.max, Math.max(needed, this.buffer.length * 2)));
      this.buffer.copy(grown, 0, 0, this.used);
      this.buffer = grown;
    }
    chunk.copy(this.buffer, this.used);
    this.used = needed;
    return true;
  }

  bytes(): Buffer {
    return this.buffer.subarray(0, this.used);
  }
}
