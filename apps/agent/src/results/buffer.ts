// Results wait here until the server has acknowledged them: bounded by count and by bytes, in the order they were made.
// When the buffer is full the oldest result goes, and the loss is counted (droppedTotal) and reported.
// A result is sent, stays here "in flight", and is removed only by an acknowledgement; a connection that ends puts the
// results in flight back in front of the rest.
//
// Results are taken oldest first and acknowledged in the order of sending, so the results in flight are always a prefix of
// the queue: taking, acknowledging and the counters never walk more than that prefix (at most the window of the connection).

export interface BufferLimits {
  readonly maxCount: number;
  readonly maxBytes: number;
}

/** About 10,000 results of 1 KiB, or a few minutes of 5,000 checks; at most 32 MiB of memory. */
export const DEFAULT_BUFFER_LIMITS: BufferLimits = Object.freeze({ maxCount: 20_000, maxBytes: 32 * 1024 * 1024 });

export interface Buffered {
  readonly seq: number;
  /** The encoded message, as it will be sent. */
  readonly text: string;
  readonly bytes: number;
}

interface Entry extends Buffered {
  inFlight: boolean;
}

export class ResultBuffer {
  private readonly entries: Entry[] = [];
  private bytes = 0;
  private nextSeq = 1;
  private dropped = 0;
  /** Length and bytes of the prefix that is in flight. */
  private flightCount = 0;
  private flightBytes = 0;

  constructor(private readonly limits: BufferLimits) {
    if (!(limits.maxCount >= 1 && limits.maxBytes >= 1)) throw new RangeError('buffer limits');
  }

  /** Adds a result; returns how many old ones had to go for it. A result larger than the whole buffer is refused (false). */
  push(text: string): { readonly accepted: boolean; readonly dropped: number } {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.limits.maxBytes) {
      this.dropped += 1;
      return { accepted: false, dropped: 1 };
    }
    let dropped = 0;
    while (this.entries.length > 0 && (this.entries.length + 1 > this.limits.maxCount || this.bytes + bytes > this.limits.maxBytes)) {
      const oldest = this.entries.shift();
      if (oldest === undefined) break;
      this.bytes -= oldest.bytes;
      if (oldest.inFlight) {
        // its acknowledgement is ignored when it comes
        this.flightCount -= 1;
        this.flightBytes -= oldest.bytes;
      }
      dropped += 1;
    }
    this.dropped += dropped;
    this.entries.push({ seq: this.nextSeq, text, bytes, inFlight: false });
    this.nextSeq += 1;
    this.bytes += bytes;
    return { accepted: true, dropped };
  }

  /** The oldest results not yet in flight, at most `maxCount` and `maxBytes` together (at least one); they are now in flight. */
  take(maxCount: number, maxBytes: number): readonly Buffered[] {
    const batch: Buffered[] = [];
    let size = 0;
    for (let i = this.flightCount; i < this.entries.length; i += 1) {
      const entry = this.entries[i];
      if (entry === undefined || batch.length >= maxCount || (batch.length > 0 && size + entry.bytes > maxBytes)) break;
      entry.inFlight = true;
      batch.push({ seq: entry.seq, text: entry.text, bytes: entry.bytes });
      size += entry.bytes;
    }
    this.flightCount += batch.length;
    this.flightBytes += size;
    return batch;
  }

  /** The server has them: they go. Unknown numbers (dropped meanwhile) are ignored. Walks only the prefix in flight. */
  ack(seqs: Iterable<number>): number {
    const done = new Set(seqs);
    if (done.size === 0) return 0;
    const kept: Entry[] = [];
    let removed = 0;
    for (let i = 0; i < this.flightCount; i += 1) {
      const entry = this.entries[i];
      if (entry === undefined) break;
      if (done.has(entry.seq)) {
        this.bytes -= entry.bytes;
        this.flightBytes -= entry.bytes;
        removed += 1;
      } else kept.push(entry);
    }
    if (removed > 0) {
      this.entries.splice(0, this.flightCount, ...kept);
      this.flightCount = kept.length;
    }
    return removed;
  }

  /** The connection ended before an acknowledgement: everything in flight is sent again, in its order. */
  requeue(): void {
    for (let i = 0; i < this.flightCount; i += 1) {
      const entry = this.entries[i];
      if (entry !== undefined) entry.inFlight = false;
    }
    this.flightCount = 0;
    this.flightBytes = 0;
  }

  get size(): number {
    return this.entries.length;
  }

  get sizeBytes(): number {
    return this.bytes;
  }

  /** Results not yet sent. */
  get pending(): number {
    return this.entries.length - this.flightCount;
  }

  get inFlight(): number {
    return this.flightCount;
  }

  get inFlightBytes(): number {
    return this.flightBytes;
  }

  /** Results lost since the start of the agent because the buffer was full. */
  get droppedTotal(): number {
    return this.dropped;
  }
}
