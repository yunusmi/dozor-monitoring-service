// Redaction of free text (error messages, stacks, command output). A safety net, not a boundary: a secret without a known
// form and without a name next to it, or wrapped in base64, is not found.
// Every detector marks ranges of the ORIGINAL text and the union is cut out once: detectors cannot hide secrets from each other.
// Borders are chosen towards hiding too much.
import { databaseSpans } from './database.ts';
import { decodeView, toOriginal, type View } from './decode.ts';
import { namedSpans } from './named.ts';
import { BudgetError, Meter, Scan, type Span } from './scan.ts';
import { REDACTED } from './secret.ts';
import { valueSpans } from './values.ts';

/** Longer text is cut before the scan. */
export const MAX_TEXT_LENGTH = 32_768;
export const TRUNCATED = '[truncated]';
/** Text encoded more often than this is not decoded further. */
const DECODE_LEVELS = 3;
/** Visits per character that ordinary text never needs; above them the text is dropped instead of scanned on. */
export const STEPS_PER_CHAR = 200;
const BASE_STEPS = 20_000;

function detect(text: string, meter: Meter, isCut: boolean): Span[] {
  const scan = new Scan(text, meter, isCut);
  valueSpans(scan);
  namedSpans(scan);
  databaseSpans(scan);
  return scan.spans;
}

function replaceSpans(text: string, spans: Span[]): string {
  spans.sort((a, b) => a[0] - b[0]);
  let out = '';
  let position = 0;
  for (const [start, end] of spans) {
    if (end <= position || end <= start) continue;
    if (start >= position) out += text.slice(position, start) + REDACTED;
    position = end;
  }
  return out + text.slice(position);
}

export interface TextResult {
  readonly text: string;
  /** Character visits: the deterministic cost of the call. */
  readonly steps: number;
}

/**
 * Never throws. `maxLength`: longer text is cut before the scan. `maxSteps`: what the caller can still pay; a text that needs
 * more is dropped, so one text cannot take the budget of the texts after it.
 */
export function redactTextMetered(text: string, maxLength = MAX_TEXT_LENGTH, maxSteps = Number.POSITIVE_INFINITY): TextResult {
  let input = text;
  let suffix = '';
  const isCut = text.length > maxLength;
  if (isCut) {
    // A word cut in the middle is not recognisable any more (a connection string before its `@`), so it is dropped.
    let end = maxLength;
    while (end > 0 && !/\s/.test(text.charAt(end - 1))) end -= 1;
    input = text.slice(0, end);
    suffix = TRUNCATED;
  }
  const meter = new Meter(Math.min(BASE_STEPS + input.length * STEPS_PER_CHAR, maxSteps));
  try {
    const spans = detect(input, meter, isCut);
    let view: View | null = null;
    for (let level = 0; level < DECODE_LEVELS; level += 1) {
      view = decodeView(input, view, meter);
      if (view === null) break;
      for (const span of detect(view.text, meter, isCut)) spans.push(toOriginal(view, span));
    }
    return { text: replaceSpans(input, spans) + suffix, steps: meter.steps };
  } catch (error) {
    // Anything else is a defect of a detector. The text was not checked to the end, so nothing of it may be shown, and an
    // exception out of a logger would hide the event itself.
    return { text: error instanceof BudgetError ? TRUNCATED : REDACTED, steps: meter.steps };
  }
}

/** Never throws. The result has the secrets replaced with `[redacted]`. */
export function redactText(text: string): string {
  return typeof text === 'string' ? redactTextMetered(text).text : REDACTED;
}
