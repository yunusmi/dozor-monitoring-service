// The push handler of an instance without a push provider (T-304, T-306). It ends every push delivery at once (cancelled push_off),
// so the consumer never waits a minute at a time for a sender until the row expires. The consumer logs one info line per such delivery
// (notifier.cancelled); that alone hides a deployment that silently drops every push, so the handler also counts them and says so
// as a warning: at the first cancellation, then at most once per `warnEveryMs`, with the counts since the previous warning and in
// total. The counts are numbers only: never a company, a person, a device or a token.
import type { Logger } from '../../logger.ts';
import type { DeliveryOutcome, MessageHandler } from '../core/consumer.ts';

/** The reason of the cancelled outcome (the consumer logs notifier.cancelled with it; the worker logged notifier.push_off at start). */
export const PUSH_OFF_REASON = 'push_off';

/** Default spacing of the warnings: a burst of cancellations is one line per quarter of an hour, not one per delivery. */
export const PUSH_OFF_WARN_EVERY_MS = 15 * 60_000;

export interface PushOffOptions {
  readonly logger: Logger;
  readonly now?: () => number;
  /** Positive milliseconds; anything else is refused at construction (a NaN would otherwise warn on every delivery or never). */
  readonly warnEveryMs?: number;
}

export interface PushOffCounts {
  /** Push deliveries cancelled since this instance started. */
  readonly total: number;
  /** Of them, the ones not yet in a warning. */
  readonly unreported: number;
}

export class PushOffHandler implements MessageHandler {
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #warnEveryMs: number;
  #total = 0;
  #unreported = 0;
  #lastWarnAt: number | null = null;

  constructor(options: PushOffOptions) {
    const every = options.warnEveryMs ?? PUSH_OFF_WARN_EVERY_MS;
    if (!Number.isSafeInteger(every) || every <= 0) throw new RangeError('warnEveryMs must be a positive integer');
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#warnEveryMs = every;
  }

  /** The counter: read by the worker's tests and available to a metrics exporter. */
  counts(): PushOffCounts {
    return { total: this.#total, unreported: this.#unreported };
  }

  handle(): Promise<DeliveryOutcome> {
    this.#total += 1;
    this.#unreported += 1;
    const now = this.#now();
    // A clock that is not a finite number (or that went back) warns rather than stays silent: the warning is what must not be lost.
    const last = this.#lastWarnAt;
    const due = last === null || !Number.isFinite(now) || now < last || now - last >= this.#warnEveryMs;
    if (due) {
      this.#logger.warn('notifier.push_off_cancelled', {
        cancelled: this.#unreported,
        total: this.#total,
        reason: 'no push credentials on this instance: push deliveries are cancelled, nobody gets a push',
      });
      this.#unreported = 0;
      this.#lastWarnAt = Number.isFinite(now) ? now : null;
    }
    return Promise.resolve({ kind: 'cancelled', reason: PUSH_OFF_REASON });
  }
}
