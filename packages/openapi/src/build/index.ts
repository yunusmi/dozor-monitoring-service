// Builds the OpenAPI 3.1 document of the API from the zod contracts (descriptors + z.toJSONSchema). Pure: the same options give
// the same document. Schemas are never written by hand; see ../schema for what zod cannot express.
//
// Audience:
//  - 'public': only the endpoints an API token (CI, Terraform) can call, i.e. those with an `api_token` auth entry. Security is
//    the bearer API token with the scope(s) of the endpoint.
//  - 'all': the whole REST API (sessions, mobile bearer, agent, public status endpoints too).
import { ErrorResponseTolerant, IDEMPOTENCY_KEY_HEADER, IdempotencyKey, type AuthMethod, type Endpoint, type ResponseSpec } from '@dozor/contracts/common';
import { ALL_ENDPOINTS, AREAS, type Area, CONTRACT_MODULES } from '../endpoints/index.ts';
import { type Json, type JsonObject, isList, isObject, toJson } from '../json/index.ts';
import { contractNames } from '../names/index.ts';
import { shareSchemas } from '../share/index.ts';
import { add, hoistDefinitions, isEmptyObjectSchema, toSchema } from '../schema/index.ts';
import { MANAGED_BY_FIELD, TERRAFORM_RESOURCES, type TerraformResource, missingRoles, terraformIndex } from '../terraform/index.ts';

export type Audience = 'public' | 'all';

export interface BuildOptions {
  readonly audience: Audience;
  /** Scheme and host the API is served from, no path. */
  readonly origin?: string;
  /** `info.version`: the version of the DOCUMENT (it follows the contracts, not the URL prefix `v1`). */
  readonly version?: string;
  /**
   * The contracts to describe; default every area of @dozor/contracts. For tests and tools that check how a contract the
   * repository does not have (yet) would be written. Shared schemas are still named after the exports of the real contracts.
   */
  readonly areas?: readonly Area[];
}

export const DEFAULT_ORIGIN = 'https://app.dozor.run';
export const DOCUMENT_VERSION = '1.0.0';
const API_PREFIX = '/api/v1';
/** Other prefixes some descriptors use (the public status endpoints); each becomes a `servers` override of its path item. */
const OTHER_PREFIXES: readonly string[] = ['/public/v1'];
const METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;

const STATUS_TEXT: Readonly<Record<number, string>> = { 200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No content' };

const ERROR_RESPONSES: Readonly<Record<string, { readonly status: string; readonly description: string }>> = {
  UnexpectedError: { status: 'default', description: 'Any other error, including 5xx (`internal`, `unavailable`) and 4xx codes added later. `error.code` is an open string: handle unknown codes by their HTTP status.' },
  ValidationFailed: { status: '400', description: 'The request is invalid (`validation_failed` and the other 400 codes); `error.field` names the field.' },
  Unauthenticated: { status: '401', description: 'No valid credentials (`unauthenticated`, `token_invalid`, `token_expired`).' },
  Forbidden: { status: '403', description: 'The credentials lack the role, the environment access or the token scope (`forbidden`, `insufficient_scope`, `env_scope_denied`).' },
  NotFound: { status: '404', description: 'The object does not exist or is not visible to the caller (`not_found`).' },
  Conflict: { status: '409', description: 'The request conflicts with the state of the object or with an earlier request (`conflict`, `invalid_state`, `idempotency_conflict`, `idempotency_in_progress`).' },
  PayloadTooLarge: { status: '413', description: 'The request body is too large (`payload_too_large`).' },
  RateLimited: { status: '429', description: 'Too many requests (`rate_limited`); wait before retrying.' },
};

const INFO_DESCRIPTION = [
  'Management API of Dozor: services, checks, incidents, deploys and analytics.',
  'Every error is `{"error": {"code", "message", "field"?}}`; clients switch on `error.code`.',
  'A POST that lists the `Idempotency-Key` header can be repeated safely with the same key.',
  'The region of a company is chosen when it is created; send requests to the host of that region.',
  'Schemas are generated from the zod contracts. A custom predicate (`refine`) is not expressed in a schema and the server still enforces it.',
  'Where a response type cannot be expressed (a transform), the operation carries `x-dozor-input-type-fallback`.',
].join('\n');

type Kind = AuthMethod['kind'];

interface Security {
  readonly requirements: Json[];
  readonly kinds: readonly Kind[];
  readonly scopes: readonly string[];
}

const SCHEME_OF_KIND: Readonly<Partial<Record<Kind, string>>> = { session: 'sessionCookie', bearer: 'userBearer', agent: 'agentBearer' };

function securityOf(auth: readonly AuthMethod[], audience: Audience): Security {
  const kinds: Kind[] = [];
  const scopes: string[] = [];
  const requirements: Json[] = [];
  const seen = new Set<string>();
  const push = (r: JsonObject): void => {
    const key = JSON.stringify(r);
    if (!seen.has(key)) {
      seen.add(key);
      requirements.push(r);
    }
  };
  for (const a of auth) {
    if (audience === 'public' && a.kind !== 'api_token') continue;
    if (!kinds.includes(a.kind)) kinds.push(a.kind);
    if (a.kind === 'api_token') {
      // Any ONE of the scopes is enough: one alternative requirement per scope.
      if (a.scopes.length === 0) push({ apiToken: [] });
      for (const s of a.scopes) {
        if (!scopes.includes(s)) scopes.push(s);
        push({ apiToken: [s] });
      }
    } else {
      const scheme = SCHEME_OF_KIND[a.kind];
      // public, path_token and action_token carry no Authorization header: the token (if any) is in the path or the payload.
      if (scheme !== undefined) push({ [scheme]: [] });
    }
  }
  return { requirements, kinds, scopes };
}

function pathOf(full: string, origin: string): { path: string; servers: Json | undefined } {
  if (full.startsWith(`${API_PREFIX}/`)) return { path: full.slice(API_PREFIX.length), servers: undefined };
  for (const p of OTHER_PREFIXES) {
    if (full.startsWith(`${p}/`)) return { path: full.slice(p.length), servers: [{ url: `${origin}${p}` }] };
  }
  throw new Error(`${full}: not under ${[API_PREFIX, ...OTHER_PREFIXES].join(' or ')}`);
}

/**
 * A query value arrives as a string, so its INPUT schema is a string pattern and loses the numeric bounds and the default of the
 * contract (`qInt(1, 200).default(50)`). The OUTPUT side still has them: they are added as `x-dozor-minimum`/`x-dozor-maximum`
 * and the default is written as the string a client would send.
 */
function withNumericHints(input: JsonObject, output: JsonObject): JsonObject {
  const inProps = input['properties'];
  const outProps = output['properties'];
  if (!isObject(inProps) || !isObject(outProps)) return input;
  const props: JsonObject = {};
  for (const [name, p] of Object.entries(inProps)) {
    const o = outProps[name];
    if (!isObject(p) || !isObject(o) || p['type'] !== 'string' || (o['type'] !== 'integer' && o['type'] !== 'number')) {
      props[name] = p;
      continue;
    }
    props[name] = {
      ...p,
      ...(typeof o['minimum'] === 'number' ? { 'x-dozor-minimum': o['minimum'] } : {}),
      ...(typeof o['maximum'] === 'number' ? { 'x-dozor-maximum': o['maximum'] } : {}),
      ...(typeof o['default'] === 'number' ? { default: String(o['default']) } : {}),
    };
  }
  return { ...input, properties: props };
}

// Keywords of a params/query object schema that parameters can carry: one parameter per property, nothing else.
const PARAMETER_OBJECT_KEYS = new Set(['type', 'properties', 'required', 'additionalProperties', '$defs', 'description', 'title']);

function parametersOf(where: 'path' | 'query', schema: JsonObject, opId: string, components: Map<string, Json>): Json[] {
  if (isEmptyObjectSchema(schema)) return [];
  const props = schema['properties'];
  const extra = schema['additionalProperties'];
  // Fail closed: free keys (a record, a catch-all), a combinator or a pattern cannot be written as named parameters.
  if (schema['type'] !== 'object' || !isObject(props) || !Object.keys(schema).every((k) => PARAMETER_OBJECT_KEYS.has(k)) || (extra !== undefined && extra !== false)) {
    throw new Error(`${opId}: ${where} parameters must be named properties of an object schema`);
  }
  const required = new Set(isList(schema['required']) ? schema['required'].filter((r): r is string => typeof r === 'string') : []);
  // Definitions (a recursive parameter type) are hoisted once for the whole object; `#` would mean the whole object, which no
  // single parameter can refer to, so it is refused.
  const defs = schema['$defs'];
  const hoisted = hoistDefinitions(defs === undefined ? { properties: props } : { properties: props, $defs: defs }, `${opId}.${where}`, components, { rootRef: 'refuse' });
  const out: Json[] = [];
  for (const [name, raw] of Object.entries(isObject(hoisted['properties']) ? hoisted['properties'] : {})) {
    if (!isObject(raw)) throw new Error(`${opId}: parameter ${name} is not a schema`);
    const { description, ...rest } = raw;
    out.push({
      name,
      in: where,
      required: where === 'path' ? true : required.has(name),
      ...(typeof description === 'string' ? { description } : {}),
      schema: rest,
    });
  }
  return out;
}

function describeResponse(spec: ResponseSpec): string {
  return STATUS_TEXT[spec.status] ?? 'Success';
}

interface Operation {
  readonly area: string;
  readonly endpoint: Endpoint;
}

function operationOf(
  { area, endpoint: e }: Operation,
  audience: Audience,
  components: Map<string, Json>,
  tfIndex: ReadonlyMap<string, { readonly resource: string; readonly role: string }>,
): JsonObject {
  const fallback: string[] = [];
  // Parameters (path, query) and the Idempotency-Key header.
  const params: Json[] = [];
  const pathSchema = toSchema(e.params, 'input');
  const querySchema = toSchema(e.query, 'input');
  if (pathSchema.inputTypeFallback) fallback.push('params');
  if (querySchema.inputTypeFallback) fallback.push('query');
  params.push(...parametersOf('path', pathSchema.schema, e.id, components));
  params.push(...parametersOf('query', withNumericHints(querySchema.schema, toSchema(e.query, 'output').schema), e.id, components));
  if (e.idempotent) params.push({ $ref: '#/components/parameters/IdempotencyKey' });

  // Request body: nothing when the descriptor accepts none.
  let requestBody: JsonObject | undefined;
  const bodySchema = toSchema(e.body, 'input');
  if (bodySchema.inputTypeFallback) fallback.push('body');
  if (!isEmptyObjectSchema(bodySchema.schema)) {
    requestBody = {
      required: !e.body.safeParse(undefined).success,
      content: { 'application/json': { schema: hoistDefinitions(bodySchema.schema, `${e.id}.body`, components) } },
    };
  }

  // Success responses: one entry per status, one media type per content type.
  const responses: JsonObject = {};
  e.responses.forEach((spec, i) => {
    const key = String(spec.status);
    const existing = responses[key];
    const entry: JsonObject = isObject(existing) ? { ...existing } : { description: describeResponse(spec) };
    if (spec.schema !== null) {
      let schema: JsonObject;
      if (spec.binary) {
        schema = { type: 'string', format: 'binary' };
      } else {
        const name = `${e.id}.response.${key}${i === 0 ? '' : `.${String(i)}`}`;
        const source = i === 0 ? e.response : spec.schema;
        const r = toSchema(source, 'output', { open: true });
        if (r.inputTypeFallback) fallback.push(`response ${key}`);
        schema = hoistDefinitions(r.schema, name, components);
      }
      const content = isObject(entry['content']) ? { ...entry['content'] } : {};
      content[spec.contentType] = { schema };
      entry['content'] = content;
    }
    responses[key] = entry;
  });

  // Error responses follow from what the descriptor says about its input and access; the contracts carry no status map.
  const hasInput = params.length > 0 || requestBody !== undefined;
  const sec = securityOf(e.auth, audience);
  const guarded = e.auth.some((a) => a.kind === 'session' || a.kind === 'bearer' || a.kind === 'api_token' || a.kind === 'agent');
  if (hasInput || e.idempotent) responses['400'] = { $ref: '#/components/responses/ValidationFailed' };
  if (guarded) responses['401'] = { $ref: '#/components/responses/Unauthenticated' };
  if (e.minRole !== null || sec.scopes.length > 0) responses['403'] = { $ref: '#/components/responses/Forbidden' };
  if (!isEmptyObjectSchema(pathSchema.schema)) responses['404'] = { $ref: '#/components/responses/NotFound' };
  // 409 is on every operation: a GET can answer `limit_reached` (analytics) and the contracts do not say which ones.
  responses['409'] = { $ref: '#/components/responses/Conflict' };
  if (requestBody !== undefined) responses['413'] = { $ref: '#/components/responses/PayloadTooLarge' };
  responses['429'] = { $ref: '#/components/responses/RateLimited' };
  responses['default'] = { $ref: '#/components/responses/UnexpectedError' };

  const tf = tfIndex.get(e.id);
  const op: JsonObject = {
    operationId: e.id,
    summary: e.summary,
    tags: [area],
    ...(e.deprecated ? { deprecated: true } : {}),
    ...(params.length > 0 ? { parameters: params } : {}),
    ...(requestBody === undefined ? {} : { requestBody }),
    responses,
    security: sec.requirements,
    'x-dozor-auth': [...sec.kinds],
    ...(sec.scopes.length > 0 ? { 'x-dozor-scopes': [...sec.scopes] } : {}),
    'x-dozor-audited': e.audited,
    'x-dozor-idempotent': e.idempotent,
    // Roles apply to people; an API token is checked by scope only, so the public document does not mention them.
    ...(audience === 'all'
      ? {
          'x-dozor-min-role': e.minRole,
          ...(e.action === undefined || e.action === null ? {} : { 'x-dozor-action': e.action }),
          ...(Object.keys(e.fieldRoles).length > 0 ? { 'x-dozor-field-roles': toJson(e.fieldRoles) } : {}),
        }
      : {}),
    ...(fallback.length > 0 ? { 'x-dozor-input-type-fallback': fallback } : {}),
    ...(tf === undefined ? {} : { 'x-dozor-terraform': { resource: tf.resource, role: tf.role } }),
  };
  return op;
}

function terraformSummary(included: ReadonlySet<string>, byId: ReadonlyMap<string, Endpoint>, audience: Audience): Json {
  const resources = TERRAFORM_RESOURCES.map((r: TerraformResource) => {
    const operations = Object.entries(r.operations).map(([id, role]) => {
      const e = byId.get(id);
      if (e === undefined) throw new Error(`Terraform resource ${r.name}: unknown operation ${id}`);
      return { operation_id: id, role, token_callable: e.auth.some((a) => a.kind === 'api_token'), in_document: included.has(id) };
    });
    const create = byId.get(Object.entries(r.operations).find(([, role]) => role === 'create')?.[0] ?? '');
    const field = create === undefined ? null : toSchema(create.body, 'input').schema['properties'];
    const managedByField = isObject(field) && MANAGED_BY_FIELD in field;
    if (audience === 'public') {
      // Only what the document describes: the operations a token can call. No internal notes.
      return { name: r.name, managed_by_field: managedByField, operations: operations.filter((o) => o.in_document).map(({ operation_id, role }) => ({ operation_id, role })) };
    }
    return { name: r.name, description: r.description, managed_by_field: managedByField, operations, missing_roles: [...missingRoles(r)] };
  });
  const serviceCreate = byId.get('services.create');
  const props = serviceCreate === undefined ? undefined : toSchema(serviceCreate.body, 'input').schema['properties'];
  const managedBy = isObject(props) ? props[MANAGED_BY_FIELD] : undefined;
  return {
    audience,
    managed_by: {
      field: MANAGED_BY_FIELD,
      description:
        "A service sets managed_by='terraform' to mark that code owns it. The field is a nullable marker of the contract; the API does not enforce it. Only the service has it.",
      schema: managedBy ?? null,
    },
    resources: audience === 'public' ? resources.filter((r) => r.operations.length > 0) : resources,
    ...(audience === 'public' ? { not_token_callable_yet: resources.filter((r) => r.operations.length === 0).map((r) => r.name) } : {}),
  };
}

let names: ReadonlyMap<string, string> | undefined;
/** Built once: the exports of the contracts do not change while the process runs. */
function sharedNames(): ReadonlyMap<string, string> {
  names ??= contractNames(CONTRACT_MODULES);
  return names;
}

export function buildOpenApiDocument(options: BuildOptions): JsonObject {
  const origin = options.origin ?? DEFAULT_ORIGIN;
  if (!/^https?:\/\/[^/]+$/.test(origin)) throw new Error('origin is a scheme and a host without a path');
  const audience = options.audience;
  const areas = options.areas ?? AREAS;
  const all = areas.flatMap((a) => a.endpoints.map((endpoint) => ({ area: a.name, endpoint })));
  const operations = all.filter(({ endpoint }) => audience === 'all' || endpoint.auth.some((a) => a.kind === 'api_token'));
  const components = new Map<string, Json>();
  const tfIndex = terraformIndex();
  const paths: Record<string, JsonObject> = {};
  const usedAreas = new Set<string>();
  const ids = new Set<string>();

  for (const op of operations) {
    const e = op.endpoint;
    if (ids.has(e.id)) throw new Error(`duplicate operation id ${e.id}`);
    ids.add(e.id);
    usedAreas.add(op.area);
    const { path, servers } = pathOf(e.path, origin);
    const item = (paths[path] ??= servers === undefined ? {} : { servers });
    const method = e.method.toLowerCase();
    if (item[method] !== undefined) throw new Error(`${e.method} ${e.path} is defined twice`);
    item[method] = operationOf(op, audience, components, tfIndex);
  }

  const sharedPaths = shareSchemas(paths, components, sharedNames());

  // Shared parts: the error body from the contract, the Idempotency-Key header, error responses.
  const errorSchema = hoistDefinitions(toSchema(ErrorResponseTolerant, 'output', { open: true }).schema, 'ErrorResponse', components);
  add(components, 'ErrorResponse', errorSchema);
  const responses: JsonObject = {};
  for (const [name, r] of Object.entries(ERROR_RESPONSES)) {
    responses[name] = { description: r.description, content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } };
  }
  const key = toSchema(IdempotencyKey, 'input');
  const parameters: JsonObject = {
    IdempotencyKey: {
      name: IDEMPOTENCY_KEY_HEADER,
      in: 'header',
      required: false,
      description: 'Makes a POST safe to repeat: the same key with the same request returns the first response; another request with the same key is a 409.',
      schema: key.schema,
    },
  };

  const securitySchemes: JsonObject = {
    apiToken: {
      type: 'http',
      scheme: 'bearer',
      description: 'API token of a company (CI, Terraform). Each operation lists the scope it needs in `security`; one scope of the list is enough.',
    },
    ...(audience === 'all'
      ? {
          sessionCookie: { type: 'apiKey', in: 'cookie', name: '__Host-dozor_session', description: 'Cookie session of the web app. The cookie is `__Host-dozor_session` (Secure, Path=/); an API started without secure cookies (local development) uses `dozor_session`.' },
          userBearer: { type: 'http', scheme: 'bearer', description: 'Access token of a mobile app.' },
          agentBearer: { type: 'http', scheme: 'bearer', description: 'Agent token (`dz_agent_...`).' },
        }
      : {}),
  };

  const sortedPaths: JsonObject = {};
  for (const p of Object.keys(sharedPaths).sort()) {
    const item = sharedPaths[p];
    if (item === undefined) continue;
    const ordered: JsonObject = {};
    if (item['servers'] !== undefined) ordered['servers'] = item['servers'];
    for (const m of METHODS) if (item[m] !== undefined) ordered[m] = item[m];
    sortedPaths[p] = ordered;
  }

  const sortedComponents: JsonObject = {};
  for (const k of [...components.keys()].sort()) sortedComponents[k] = components.get(k) ?? null;

  const byId = new Map(ALL_ENDPOINTS.map(({ endpoint }) => [endpoint.id, endpoint] as const));
  return {
    openapi: '3.1.0',
    info: {
      title: audience === 'public' ? 'Dozor public API' : 'Dozor API',
      version: options.version ?? DOCUMENT_VERSION,
      description: INFO_DESCRIPTION,
    },
    servers: [{ url: `${origin}${API_PREFIX}` }],
    tags: areas.filter((a) => usedAreas.has(a.name)).map((a) => ({ name: a.name })),
    paths: sortedPaths,
    components: { schemas: sortedComponents, responses, parameters, securitySchemes },
    'x-dozor-terraform': terraformSummary(ids, byId, audience),
  };
}
