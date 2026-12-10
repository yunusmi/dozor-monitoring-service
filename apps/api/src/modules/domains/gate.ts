// Look-ups of domains are bounded per process before the row is locked. Since T-202 the look-up itself runs outside the transaction of
// its request (app/probe-steps.ts) under VERIFY_CAPS (policy.ts): processes and company at once, a slot held while the target answers.
// This gate bounds the step before it (the stamp of the look) with the same numbers, and adds what the caps do not know: the rate per
// company and the cooldown of a name. Like the heavy reads of the audit module (audit/gate.ts): a refusal is 429 rate_limited with
// Retry-After at once, never a queue (a queue would hold the connection of the request meanwhile).
// Limits: probes at once in the process, probes at once per company, probes per minute per company, and a cooldown per (company,
// domain name) that survives deleting and creating the domain again (the cooldown of the row does not). All in VERIFY_POLICY.
// One gate per process (VERIFY_GATE, T-272): the look of a domain (POST /domains/{id}/verify) and of a status page's custom domain
// (POST /status-pages/{id}/verify-domain) count together, so a company cannot double its looks by alternating the two routes.
import { ApiError, FoundationError } from '../../app/index.ts';
import { PROBE_SETTINGS, VERIFY_POLICY, type VerifyPolicy } from './policy.ts';

const MINUTE_MS = 60_000;
/** Companies and names remembered; the oldest entries are dropped first (they have expired anyway when the table is this full). */
const MAX_REMEMBERED = 10_000;

/** Injection token of the ProbeGate of the domains module. */
export const PROBE_GATE = Symbol('dozor.domains.probe-gate');

export interface GateSlot {
  /** Refuses at once when this domain name of the company was looked at within the cooldown; otherwise counts the look. */
  claim(domain: string): void;
}

function validGatePolicy(policy: VerifyPolicy): void {
  for (const key of ['probesAtOnce', 'probesAtOncePerCompany', 'probesPerMinutePerCompany'] as const) {
    if (!Number.isSafeInteger(policy[key]) || policy[key] < 1) throw new FoundationError(`${key} must be a positive integer`);
  }
  if (!Number.isSafeInteger(policy.cooldownSeconds) || policy.cooldownSeconds < 0) throw new FoundationError('cooldownSeconds must be a non-negative integer');
}

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_REMEMBERED) {
    const oldest = map.keys().next();
    if (oldest.done === true) break;
    map.delete(oldest.value);
  }
}

const busy = (retryS: number, message: string): ApiError => new ApiError('rate_limited', message, { headers: { 'retry-after': String(Math.max(1, retryS)) } });

export class ProbeGate {
  readonly #policy: VerifyPolicy;
  /** Seconds a caller refused because others are running is told to wait: about one probe. */
  readonly #busyRetryS: number;
  #running = 0;
  readonly #runningByCompany = new Map<string, number>();
  /** Company id to the start times of its looks within the last minute, oldest first. */
  readonly #recent = new Map<string, number[]>();
  /** `orgId domain` to the time of its last look. */
  readonly #names = new Map<string, number>();

  constructor(policy: VerifyPolicy, probeTimeoutMs: number) {
    validGatePolicy(policy);
    if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs < 1) throw new FoundationError('probeTimeoutMs must be a positive integer');
    this.#policy = policy;
    this.#busyRetryS = Math.ceil(probeTimeoutMs / 1000);
  }

  /** Probes running in this process now (for tests). */
  get running(): number {
    return this.#running;
  }

  /** Runs `fn` with a slot when the process and the company have one free and the company is within its rate; else refuses at once. */
  async run<T>(orgId: string, now: Date, fn: (slot: GateSlot) => Promise<T>): Promise<T> {
    const nowMs = now.getTime();
    if (!Number.isFinite(nowMs)) throw new FoundationError('now is not a valid time');
    if (this.#running >= this.#policy.probesAtOnce) throw busy(this.#busyRetryS, 'too many domains are being looked at, try again in a moment');
    const companyRunning = this.#runningByCompany.get(orgId) ?? 0;
    if (companyRunning >= this.#policy.probesAtOncePerCompany) throw busy(this.#busyRetryS, 'a domain of the company is being looked at, try again in a moment');
    // Looks in the future (a clock that went back) count as now: they never free the rate early.
    const recent = (this.#recent.get(orgId) ?? []).filter((at) => nowMs - at < MINUTE_MS);
    if (recent.length >= this.#policy.probesPerMinutePerCompany) {
      const oldest = Math.min(...recent);
      throw busy(Math.ceil((oldest + MINUTE_MS - nowMs) / 1000), 'the company looked at many domains this minute, try again later');
    }
    this.#running += 1;
    this.#runningByCompany.set(orgId, companyRunning + 1);
    const slot: GateSlot = {
      claim: (domain) => {
        const key = `${orgId} ${domain}`;
        const last = this.#names.get(key);
        const waitMs = last === undefined ? 0 : this.#policy.cooldownSeconds * 1000 - Math.max(0, nowMs - last);
        if (waitMs > 0) throw busy(Math.min(this.#policy.cooldownSeconds, Math.ceil(waitMs / 1000)), 'the domain was looked at a moment ago, try again later');
        remember(this.#names, key, nowMs);
        recent.push(nowMs);
        remember(this.#recent, orgId, recent);
      },
    };
    try {
      return await fn(slot);
    } finally {
      this.#running -= 1;
      const left = (this.#runningByCompany.get(orgId) ?? 1) - 1;
      if (left <= 0) this.#runningByCompany.delete(orgId);
      else this.#runningByCompany.set(orgId, left);
    }
  }
}

/**
 * The gate of the running API: the domains module and the status pages module (verify-domain) are given this one object, so the
 * numbers of VERIFY_POLICY hold for both routes together in a process (T-272), as VERIFY_CAPS do for the look-up itself.
 */
export const VERIFY_GATE: ProbeGate = new ProbeGate(VERIFY_POLICY, PROBE_SETTINGS.timeoutMs);
