// The Bot API over plain fetch (no SDK, docs/DEPENDENCIES.md). Requests go to https://api.telegram.org only: the origin is a constant,
// the token is checked against the BotFather form before it becomes a part of the path, and redirects are refused.
// Nothing of a request or an answer is logged here: the path holds the token, the body holds the chat and the text. Errors become codes.
import { BOT_TOKEN } from './settings.ts';

export const TELEGRAM_API_ORIGIN = 'https://api.telegram.org';
/** Upper bound of one request (connection, TLS, answer); far inside the take of a row (consumer TAKE_LEASE_MS - TAKE_MARGIN_MS). */
export const TELEGRAM_TIMEOUT_MS = 15_000;
/** An answer of the Bot API is small; a larger one is not read. */
const MAX_ANSWER_BYTES = 64 * 1024;

/** The part of fetch this client uses (tests inject a fake that answers a `Response`; production passes globalThis.fetch). */
export type TelegramFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: 'error' },
) => Promise<Pick<Response, 'status' | 'headers' | 'body'>>;

/** What Telegram answered, reduced to what decides the outcome. `description` is never logged. */
export type TelegramResult =
  | { readonly kind: 'ok'; readonly messageId: number | null }
  | {
      readonly kind: 'error';
      readonly status: number;
      readonly errorCode: number | null;
      readonly description: string;
      readonly retryAfterS: number | null;
      readonly migrateTo: boolean;
    }
  | { readonly kind: 'network'; readonly reason: 'timeout' | 'aborted' | 'connection' | 'answer_unreadable' | 'bad_token' };

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function seconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.ceil(value) : null;
}

/** Retry-After of the HTTP answer in seconds (Telegram also puts it in parameters.retry_after). */
function retryAfterHeader(value: string | null): number | null {
  if (value === null || !/^[0-9]{1,7}$/.test(value.trim())) return null;
  return Number(value.trim());
}

export function readAnswer(status: number, text: string, retryAfter: string | null): TelegramResult {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (isRecord(body) && body['ok'] === true && status >= 200 && status < 300) {
    const result = body['result'];
    const id = isRecord(result) ? result['message_id'] : undefined;
    return { kind: 'ok', messageId: typeof id === 'number' && Number.isSafeInteger(id) ? id : null };
  }
  const parameters = isRecord(body) && isRecord(body['parameters']) ? body['parameters'] : {};
  const code = isRecord(body) ? body['error_code'] : undefined;
  const description = isRecord(body) && typeof body['description'] === 'string' ? body['description'].slice(0, 500) : '';
  return {
    kind: 'error',
    status,
    errorCode: typeof code === 'number' && Number.isSafeInteger(code) ? code : null,
    description,
    retryAfterS: seconds(parameters['retry_after']) ?? retryAfterHeader(retryAfter),
    migrateTo: parameters['migrate_to_chat_id'] !== undefined,
  };
}

/**
 * The UTF-8 text of an answer, read chunk by chunk; null as soon as more than MAX_ANSWER_BYTES arrived (the rest is never read, the
 * stream is cancelled) or when the bytes are not UTF-8. The Bot API never sends such an answer.
 */
export async function boundedText(body: ReadableStream<Uint8Array> | null, maxBytes: number = MAX_ANSWER_BYTES): Promise<string | null> {
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

/** One call of the Bot API. Never throws: every failure is a result. */
export async function callTelegram(
  fetchImpl: TelegramFetch,
  token: string,
  method: 'sendMessage',
  payload: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
  timeoutMs: number = TELEGRAM_TIMEOUT_MS,
): Promise<TelegramResult> {
  if (!BOT_TOKEN.test(token)) return { kind: 'network', reason: 'bad_token' };
  if (signal.aborted) return { kind: 'network', reason: 'aborted' };
  const timeout = AbortSignal.timeout(timeoutMs);
  const both = AbortSignal.any([signal, timeout]);
  let response: Awaited<ReturnType<TelegramFetch>>;
  try {
    response = await fetchImpl(`${TELEGRAM_API_ORIGIN}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: both,
      redirect: 'error',
    });
  } catch {
    // the error of fetch may name the URL (and with it the token): it is dropped, only its kind is kept
    if (timeout.aborted) return { kind: 'network', reason: 'timeout' };
    return { kind: 'network', reason: signal.aborted ? 'aborted' : 'connection' };
  }
  let text: string | null;
  try {
    text = await boundedText(response.body);
  } catch {
    return { kind: 'network', reason: timeout.aborted ? 'timeout' : 'answer_unreadable' };
  }
  if (text === null) return { kind: 'network', reason: 'answer_unreadable' };
  return readAnswer(response.status, text, response.headers.get('retry-after'));
}

/**
 * Why a chat of the company does not take messages: the X8 banner «Telegram не принимает». Telegram tells most of them only in the
 * text of the description (400 Bad Request has no finer code), so the known phrases are matched.
 */
export const CHAT_PROBLEMS = ['bot_removed', 'no_rights', 'chat_not_found', 'topic_not_found', 'chat_migrated', 'bot_token_invalid'] as const;
export type ChatProblem = (typeof CHAT_PROBLEMS)[number];

export function chatProblemOf(result: Extract<TelegramResult, { kind: 'error' }>): ChatProblem | null {
  const text = result.description.toLowerCase();
  if (result.status === 401 || result.status === 404) return 'bot_token_invalid';
  if (result.status === 403) return 'bot_removed';
  if (result.status !== 400) return null;
  if (result.migrateTo || text.includes('upgraded to a supergroup')) return 'chat_migrated';
  if (text.includes('message thread not found') || text.includes('topic_deleted') || text.includes('topic closed')) return 'topic_not_found';
  if (text.includes('chat not found') || text.includes('peer_id_invalid')) return 'chat_not_found';
  if (text.includes('not enough rights') || text.includes('have no rights') || text.includes('chat_write_forbidden')) return 'no_rights';
  return null;
}
