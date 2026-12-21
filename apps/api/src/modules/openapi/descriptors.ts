// Endpoints of T-324 that @dozor/contracts does not have yet. TODO-contracts: move them to packages/contracts (an `openapi` area, with
// its row of the endpoint table) and drop this file.
//
// Who may read which document (decided in T-324):
//  - `openapi.get`: the PUBLIC document (the endpoints an API token can call, `audience: 'public'` of @dozor/openapi) needs no
//    credentials. It is the contract integrators and the Terraform provider are written against, and it names nothing a stranger could
//    not learn by calling the API.
//  - `openapi.full`: the WHOLE API (sessions, mobile, agent, the public status endpoints, roles and field roles) only for a signed-in
//    person (cookie session or mobile bearer, no company needed). An API token is not enough: it can call only what the public document
//    describes, and the full one is a description of the clients of the product, not of the integration surface.
import { z } from 'zod';
import { NONE, PUBLIC, USER, defineEndpoint } from '@dozor/contracts/common';

/**
 * An OpenAPI 3.1 document as @dozor/openapi builds it. Only the top is described: the document is generated from the contracts and
 * checked there, and a deep schema here would parse 100 KB on every request (`toOutcome` parses the answer of every route).
 */
export const OpenApiDocument = z.looseObject({
  openapi: z.literal('3.1.0'),
  info: z.looseObject({ title: z.string(), version: z.string() }),
  paths: z.record(z.string(), z.unknown()),
});

export const openapiGet = defineEndpoint({
  ...NONE,
  id: 'openapi.get',
  method: 'GET',
  path: '/api/v1/openapi.json',
  auth: PUBLIC,
  response: OpenApiDocument,
  summary: 'The OpenAPI document of the endpoints an API token can call (CI, Terraform), with the x-dozor-terraform map',
});

export const openapiFull = defineEndpoint({
  ...NONE,
  id: 'openapi.full',
  method: 'GET',
  path: '/api/v1/openapi/full.json',
  auth: USER,
  minRole: 'user',
  response: OpenApiDocument,
  summary: 'The OpenAPI document of the whole API, for a signed-in person',
});

export const endpoints = [openapiGet, openapiFull] as const;
