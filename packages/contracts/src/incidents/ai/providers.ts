// AI providers over plain HTTP (Q-13, owner 2026-12-23): no SDK, no new dependency, the global `fetch` (injected, so tests stub it).
//   region ru -> YandexGPT (Yandex Cloud Foundation Models, text completion API; data of RU companies stays in RU)
//   region eu -> Claude (Anthropic Messages API)
//   a fake provider for tests and development (never in production).
// Without the keys of a region its AI is off. Keys, the folder id and the models come from the environment; the NAMES are in AI_ENV.
// Nothing here logs. A failure is an AiProviderError with a kind and the HTTP status at most: never a body of the provider (it may echo
// the prompt) and never a header (the key). A redirect is never followed (post()).
import { label } from './scrub.ts';

export const AI_ENV = Object.freeze({
  anthropicKey: 'ANTHROPIC_API_KEY',
  /** Default `claude-opus-5-5`. */
  anthropicModel: 'ANTHROPIC_MODEL',
  /** Default https://api.anthropic.com (an https URL only). */
  anthropicBaseUrl: 'ANTHROPIC_BASE_URL',
  yandexKey: 'YANDEX_GPT_API_KEY',
  yandexFolder: 'YANDEX_GPT_FOLDER_ID',
  /** Default `yandexgpt/latest` (the model URI is gpt://<folder>/<model>). */
  yandexModel: 'YANDEX_GPT_MODEL',
  /** Default https://llm.api.cloud.yandex.net (an https URL only). */
  yandexBaseUrl: 'YANDEX_GPT_BASE_URL',
  /** `on`: both regions use the fake provider (development only; ignored when NODE_ENV is production). */
  fake: 'AI_FAKE_PROVIDER',
});

export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-5';
export const DEFAULT_YANDEX_MODEL = 'yandexgpt/latest';
export const ANTHROPIC_VERSION = '2026-10-21';
/** Models that take `output_config.effort` and the server-side refusal fallback (`fallbacks: "default"`). Another model gets neither. */
const CURRENT_CLAUDE = new Set(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5']);
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** Bytes of a provider answer read at most. */
const MAX_RESPONSE_BYTES = 1_000_000;

/**
 * What a provider is asked over (the global fetch in production). `redirect` is always 'error': a redirect is never followed, since Node
 * would send the key headers and the prompt again to the other host (and a ru prompt could leave the region).
 */
export type FetchLike = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: 'error' },
) => Promise<Response>;

export interface AiRequest {
  readonly system: string;
  readonly user: string;
  readonly maxTokens: number;
  readonly signal: AbortSignal;
}
export interface AiAnswer {
  readonly text: string;
  readonly model: string;
}
export interface AiProvider {
  readonly name: 'claude' | 'yandex' | 'fake';
  complete(request: AiRequest): Promise<AiAnswer>;
}

export type AiFailure = 'timeout' | 'network' | 'http' | 'refused' | 'truncated' | 'invalid_response';
export class AiProviderError extends Error {
  override readonly name = 'AiProviderError';
  readonly kind: AiFailure;
  readonly status: number | null;
  constructor(kind: AiFailure, status: number | null = null, options?: { readonly cause?: unknown }) {
    super(status === null ? `ai provider: ${kind}` : `ai provider: ${kind} ${String(status)}`, options);
    this.kind = kind;
    this.status = status;
  }
}

export interface ClaudeSpec {
  readonly kind: 'claude';
  readonly apiKey: string;
  readonly model: string;
  readonly baseUrl: string;
}
export interface YandexSpec {
  readonly kind: 'yandex';
  readonly apiKey: string;
  readonly folderId: string;
  readonly model: string;
  readonly baseUrl: string;
}
export interface FakeSpec {
  readonly kind: 'fake';
}
export type ProviderSpec = ClaudeSpec | YandexSpec | FakeSpec;

export interface AiSettings {
  readonly ru: ProviderSpec | null;
  readonly eu: ProviderSpec | null;
  /** Names of variables that are set wrong or incompletely (never a value): for one warning at start. */
  readonly problems: readonly string[];
}

type Env = Readonly<Record<string, string | undefined>>;

const nonEmpty = (v: string | undefined): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function httpsBase(value: string | null, fallback: string): string | null {
  if (value === null) return fallback;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // A malformed URL is a configuration problem, reported by name by the caller.
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return null;
  return url.toString().replace(/\/+$/, '');
}

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const FOLDER_ID = /^[a-z0-9]{1,64}$/;

/** The providers of the two regions from the environment. A region without its keys has none (its AI is off). */
export function aiSettingsFromEnv(env: Env): AiSettings {
  const problems: string[] = [];
  if (nonEmpty(env[AI_ENV.fake]) !== null) {
    if (env['NODE_ENV'] === 'production') problems.push(AI_ENV.fake);
    else if (env[AI_ENV.fake] === 'on') return { ru: { kind: 'fake' }, eu: { kind: 'fake' }, problems };
    else problems.push(AI_ENV.fake);
  }
  let eu: ProviderSpec | null = null;
  const anthropicKey = nonEmpty(env[AI_ENV.anthropicKey]);
  if (anthropicKey !== null) {
    const model = nonEmpty(env[AI_ENV.anthropicModel]) ?? DEFAULT_CLAUDE_MODEL;
    const baseUrl = httpsBase(nonEmpty(env[AI_ENV.anthropicBaseUrl]), 'https://api.anthropic.com');
    if (!MODEL_NAME.test(model)) problems.push(AI_ENV.anthropicModel);
    else if (baseUrl === null) problems.push(AI_ENV.anthropicBaseUrl);
    else eu = { kind: 'claude', apiKey: anthropicKey, model, baseUrl };
  }
  let ru: ProviderSpec | null = null;
  const yandexKey = nonEmpty(env[AI_ENV.yandexKey]);
  const folderId = nonEmpty(env[AI_ENV.yandexFolder]);
  if (yandexKey !== null || folderId !== null) {
    const model = nonEmpty(env[AI_ENV.yandexModel]) ?? DEFAULT_YANDEX_MODEL;
    const baseUrl = httpsBase(nonEmpty(env[AI_ENV.yandexBaseUrl]), 'https://llm.api.cloud.yandex.net');
    if (yandexKey === null) problems.push(AI_ENV.yandexKey);
    else if (folderId === null || !FOLDER_ID.test(folderId)) problems.push(AI_ENV.yandexFolder);
    else if (!MODEL_NAME.test(model)) problems.push(AI_ENV.yandexModel);
    else if (baseUrl === null) problems.push(AI_ENV.yandexBaseUrl);
    else ru = { kind: 'yandex', apiKey: yandexKey, folderId, model, baseUrl };
  }
  return { ru, eu, problems };
}

/** Reads at most MAX_RESPONSE_BYTES of a body; more is an invalid response (nothing of it is kept). */
async function readJson(status: number, body: ReadableStream<Uint8Array> | null): Promise<unknown> {
  if (body === null) throw new AiProviderError('invalid_response', status);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new AiProviderError('invalid_response', status);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(all);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Not JSON: a failure of the provider, reported by kind only (the body is never kept or logged).
    throw new AiProviderError('invalid_response', status);
  }
}

async function post(fetchFn: FetchLike, url: string, headers: Record<string, string>, body: unknown, signal: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    // redirect 'error': a 3xx rejects (network failure) instead of resending the key and the prompt elsewhere
    response = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal, redirect: 'error' });
  } catch (error) {
    if (signal.aborted) throw new AiProviderError('timeout');
    throw new AiProviderError('network', null, { cause: error });
  }
  // A fetch that hands a redirect back anyway (another implementation, or an opaque redirect): a failure too, never followed.
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => undefined);
    throw new AiProviderError('network', response.status);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new AiProviderError('http', response.status);
  }
  try {
    return await readJson(response.status, response.body);
  } catch (error) {
    if (signal.aborted) throw new AiProviderError('timeout');
    throw error;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The body of a Messages API request (exported for the contract test of its shape). */
export function claudeBody(spec: ClaudeSpec, request: Pick<AiRequest, 'system' | 'user' | 'maxTokens'>): Record<string, unknown> {
  const current = CURRENT_CLAUDE.has(spec.model);
  return {
    model: spec.model,
    max_tokens: request.maxTokens,
    system: request.system,
    messages: [{ role: 'user', content: request.user }],
    // A short structured answer: low effort keeps it quick; a refusal is retried by the API on its fallback model.
    ...(current ? { output_config: { effort: 'low' }, fallbacks: 'default' } : {}),
  };
}

export function createClaudeProvider(spec: ClaudeSpec, fetchFn: FetchLike): AiProvider {
  const current = CURRENT_CLAUDE.has(spec.model);
  return {
    name: 'claude',
    async complete(request) {
      const headers: Record<string, string> = { 'x-api-key': spec.apiKey, 'anthropic-version': ANTHROPIC_VERSION, ...(current ? { 'anthropic-beta': FALLBACK_BETA } : {}) };
      const raw = await post(fetchFn, `${spec.baseUrl}/v1/messages`, headers, claudeBody(spec, request), request.signal);
      if (!isRecord(raw) || !Array.isArray(raw['content'])) throw new AiProviderError('invalid_response');
      if (raw['stop_reason'] === 'refusal') throw new AiProviderError('refused');
      if (raw['stop_reason'] === 'max_tokens') throw new AiProviderError('truncated');
      // Text blocks only: thinking and fallback blocks are skipped.
      const text = (raw['content'] as unknown[]).flatMap((block) => (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string' ? [block['text']] : [])).join('');
      if (text.trim() === '') throw new AiProviderError('invalid_response');
      return { text, model: (typeof raw['model'] === 'string' ? label(raw['model'], 100) : '') || spec.model };
    },
  };
}

/** The body of a YandexGPT completion request (exported for the contract test of its shape). */
export function yandexBody(spec: YandexSpec, request: Pick<AiRequest, 'system' | 'user' | 'maxTokens'>): Record<string, unknown> {
  return {
    modelUri: `gpt://${spec.folderId}/${spec.model}`,
    completionOptions: { stream: false, temperature: 0.2, maxTokens: String(request.maxTokens) },
    messages: [
      { role: 'system', text: request.system },
      { role: 'user', text: request.user },
    ],
  };
}

export function createYandexProvider(spec: YandexSpec, fetchFn: FetchLike): AiProvider {
  return {
    name: 'yandex',
    async complete(request) {
      const headers = { authorization: `Api-Key ${spec.apiKey}`, 'x-folder-id': spec.folderId };
      const raw = await post(fetchFn, `${spec.baseUrl}/foundationModels/v1/completion`, headers, yandexBody(spec, request), request.signal);
      const result = isRecord(raw) ? raw['result'] : undefined;
      const alternatives = isRecord(result) ? result['alternatives'] : undefined;
      const first: unknown = Array.isArray(alternatives) ? alternatives[0] : undefined;
      if (!isRecord(first)) throw new AiProviderError('invalid_response');
      const status = first['status'];
      if (status === 'ALTERNATIVE_STATUS_CONTENT_FILTER') throw new AiProviderError('refused');
      if (status === 'ALTERNATIVE_STATUS_TRUNCATED_FINAL') throw new AiProviderError('truncated');
      const message = first['message'];
      const text = isRecord(message) && typeof message['text'] === 'string' ? message['text'] : '';
      if (text.trim() === '') throw new AiProviderError('invalid_response');
      const version = isRecord(result) && typeof result['modelVersion'] === 'string' ? `${spec.model}@${result['modelVersion']}` : spec.model;
      return { text, model: label(version, 100) || spec.model };
    },
  };
}

/** The canned answer of the fake: valid for the summary and for the postmortem draft (each reads its own keys). */
export const FAKE_ANSWER = JSON.stringify({
  happening: 'Проверка сервиса падает; инцидент открыт.',
  cause: null,
  actions: ['Посмотреть последние ошибки проверки', 'Проверить недавние изменения'],
  summary: 'Сервис был недоступен.',
  impact: 'Часть запросов завершалась ошибкой.',
  root_cause: 'Причина уточняется.',
  resolution: 'Инцидент закрыт.',
  lessons: 'Добавить проверку раньше.',
  tasks: ['Разобрать причину'],
});

export function createFakeProvider(answer: (request: AiRequest) => string | Promise<string> = () => FAKE_ANSWER): AiProvider {
  return {
    name: 'fake',
    async complete(request) {
      if (request.signal.aborted) throw new AiProviderError('timeout');
      return { text: await answer(request), model: 'fake' };
    },
  };
}

export function createProvider(spec: ProviderSpec, fetchFn: FetchLike): AiProvider {
  switch (spec.kind) {
    case 'claude':
      return createClaudeProvider(spec, fetchFn);
    case 'yandex':
      return createYandexProvider(spec, fetchFn);
    case 'fake':
      return createFakeProvider();
  }
}

/** The provider of each region (null: AI is off there). */
export interface AiProviders {
  forRegion(region: string): AiProvider | null;
}

export function createProviders(settings: Pick<AiSettings, 'ru' | 'eu'>, fetchFn: FetchLike): AiProviders {
  const ru = settings.ru === null ? null : createProvider(settings.ru, fetchFn);
  const eu = settings.eu === null ? null : createProvider(settings.eu, fetchFn);
  return { forRegion: (region) => (region === 'ru' ? ru : region === 'eu' ? eu : null) };
}

/** The global fetch, typed for the providers. */
export const globalFetch: FetchLike = (input, init) => fetch(input, init);
