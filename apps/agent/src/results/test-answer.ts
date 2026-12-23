// The answer of a `check.test` (T-410): one run of a draft, as the fields of POST /checks/test (`test.result`). The run is read
// through THE mapping of results (map.ts toResultMessage), so a test judges exactly as the saved check will; only the parts a person
// reads in the form are added (HTTP status, a preview of the body or of the DNS answers).
//
// Secret values used by the run never leave in the answer: every value the run used (at least MIN_SECRET characters, as the logger)
// is replaced by REDACTED in each text, also in the escaped form JSON gives it. A target that echoes a header back (an echo endpoint)
// would otherwise send the value to the server, and from there through the broker of the API processes.
import type { z } from 'zod';
import type { TestResult } from '@dozor/contracts/agent-protocol';
import { REDACTED } from '../log/redaction.ts';
import type { RunOutput } from '../checks/runners.ts';
import { cleanText, toResultMessage } from './map.ts';

export type TestResultMessage = z.infer<typeof TestResult>;

const MIN_SECRET = 4;
const MAX_PREVIEW = 4096;
const MAX_ERROR = 1000;
const MAX_ASSERTIONS = 50;
const MAX_ASSERTION_NAME = 200;
const MAX_MS = 600_000;

const NO_PHASES = { dns: null, tcp: null, tls: null, ttfb: null } as const;

/** Codes of the answer that are not results of a checker. */
export type TestFailure = 'busy' | 'timeout' | 'secret_missing' | 'unsupported' | 'invalid' | 'cancelled' | 'internal_error';

/** An answer that ran nothing (or whose run gave nothing to read). */
export function failedTest(requestId: string, error: TestFailure): TestResultMessage {
  return { type: 'test.result', request_id: requestId, ok: false, status: null, latency_ms: null, phases: NO_PHASES, body_preview: null, assertions: [], error };
}

const ms = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(MAX_MS, value) : null);

function phasesOf(value: unknown): TestResultMessage['phases'] {
  if (typeof value !== 'object' || value === null) return NO_PHASES;
  return { dns: ms(Reflect.get(value, 'dns')), tcp: ms(Reflect.get(value, 'tcp')), tls: ms(Reflect.get(value, 'tls')), ttfb: ms(Reflect.get(value, 'ttfb')) };
}

/** Replaces every secret value (and its JSON-escaped form) in `text`. */
export function withoutSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length < MIN_SECRET) continue;
    for (const form of new Set([secret, JSON.stringify(secret).slice(1, -1)])) {
      if (out.includes(form)) out = out.split(form).join(REDACTED);
    }
  }
  return out;
}

/** Cut AFTER the redaction (a cut first could leave the start of a value), then cut again (the marker may be longer than the value). */
const clean = (text: string, max: number, secrets: readonly string[]): string => cleanText(withoutSecrets(text, secrets), max);

function statusAndPreview(output: RunOutput): { readonly status: number | null; readonly preview: string | null } {
  const { raw } = output;
  if (raw.family !== 'cloud') return { status: null, preview: null };
  const { result } = raw;
  if (result.kind === 'response') {
    const status = Number.isInteger(result.status) && result.status >= 0 && result.status <= 999 ? result.status : null;
    return { status, preview: result.body.preview === '' ? null : result.body.preview };
  }
  if (result.kind === 'answer') return { status: null, preview: result.answers.length === 0 ? null : result.answers.join('\n') };
  return { status: null, preview: null };
}

function assertionsOf(payload: unknown, secrets: readonly string[]): TestResultMessage['assertions'] {
  if (typeof payload !== 'object' || payload === null) return [];
  const list: unknown = Reflect.get(payload, 'assertions');
  if (!Array.isArray(list)) return [];
  const out: { name: string; ok: boolean }[] = [];
  for (const item of list as readonly unknown[]) {
    if (out.length >= MAX_ASSERTIONS) break;
    if (typeof item !== 'object' || item === null) continue;
    const name: unknown = Reflect.get(item, 'name');
    if (typeof name !== 'string') continue;
    out.push({ name: clean(name, MAX_ASSERTION_NAME, secrets), ok: Reflect.get(item, 'ok') === true });
  }
  return out;
}

/**
 * The answer of one run. `secrets`: the values the run could use. A run the agent stopped itself (nothing measured) is `cancelled`.
 * `ok` is the outcome of the mapping: a result that does not judge the target (no_data) is never ok.
 */
export function testAnswerOf(requestId: string, envId: string, output: RunOutput, startedAtMs: number, secrets: readonly string[]): TestResultMessage {
  const mapped = toResultMessage({ checkId: requestId, envId, raw: output.raw, dial: output.dial, startedAtMs, droppedTotal: 0 });
  if (mapped === null) return failedTest(requestId, 'cancelled');
  const { message } = mapped;
  const payload = message.payload;
  const { status, preview } = statusAndPreview(output);
  return {
    type: 'test.result',
    request_id: requestId,
    ok: message.ok,
    status,
    latency_ms: ms(message.latency_ms),
    phases: phasesOf(payload === null ? null : payload['phases']),
    body_preview: preview === null ? null : clean(preview, MAX_PREVIEW, secrets),
    assertions: assertionsOf(payload, secrets),
    error: message.error === null ? null : clean(message.error, MAX_ERROR, secrets),
  };
}
