// State between runs of a check in one environment (Redis counters, RabbitMQ timers, Kubernetes restarts, the CPU sample of a
// node). Kept in memory per check and environment, bounded, and dropped with the check or when its config changes. A state
// that is gone is not an error: every checker documents what its first run without one means.

export interface StateLimits {
  /** Of one state, as JSON. Kubernetes keeps its own below 1 MB. */
  readonly maxBytes: number;
  /** Of all states together. */
  readonly maxTotalBytes: number;
}

export const DEFAULT_STATE_LIMITS: StateLimits = Object.freeze({ maxBytes: 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024 });

interface Kept {
  readonly value: unknown;
  readonly bytes: number;
  /** For the order of eviction: the one updated longest ago goes first. */
  readonly at: number;
}

const keyOf = (checkId: string, envId: string): string => `${checkId}|${envId}`;

export class StateStore {
  private readonly states = new Map<string, Kept>();
  private total = 0;
  private tick = 0;

  constructor(private readonly limits: StateLimits) {}

  get(checkId: string, envId: string): unknown {
    return this.states.get(keyOf(checkId, envId))?.value ?? null;
  }

  /**
   * `value` null: the checker has nothing new, the kept state stays. A state larger than one may be is not kept (and the one
   * before is dropped: it no longer matches the target).
   */
  put(checkId: string, envId: string, value: unknown): 'kept' | 'unchanged' | 'too_large' {
    if (value === null || value === undefined) return 'unchanged';
    const key = keyOf(checkId, envId);
    this.remove(key);
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
      return 'too_large';
    }
    if (bytes > this.limits.maxBytes) return 'too_large';
    while (this.total + bytes > this.limits.maxTotalBytes && this.states.size > 0) this.evictOldest();
    this.tick += 1;
    this.states.set(key, { value, bytes, at: this.tick });
    this.total += bytes;
    return 'kept';
  }

  /** Every state of a check (it was removed or changed). */
  dropCheck(checkId: string): void {
    for (const key of [...this.states.keys()]) if (key.startsWith(`${checkId}|`)) this.remove(key);
  }

  dropEnv(checkId: string, envId: string): void {
    this.remove(keyOf(checkId, envId));
  }

  get size(): number {
    return this.states.size;
  }

  get bytes(): number {
    return this.total;
  }

  private remove(key: string): void {
    const kept = this.states.get(key);
    if (kept === undefined) return;
    this.states.delete(key);
    this.total -= kept.bytes;
  }

  private evictOldest(): void {
    let oldest: string | null = null;
    let at = Number.POSITIVE_INFINITY;
    for (const [key, kept] of this.states) {
      if (kept.at < at) {
        at = kept.at;
        oldest = key;
      }
    }
    if (oldest !== null) this.remove(oldest);
  }
}
