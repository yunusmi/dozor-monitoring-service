// The two documents the module serves, built once per process from @dozor/openapi (never written by hand, never read from a file).
// Building takes a few hundred milliseconds of CPU, so it happens when the module is created, not on the path of a request.
import { type Audience, DEFAULT_ORIGIN, buildOpenApiDocument } from '@dozor/openapi/build';
import type { JsonObject } from '@dozor/openapi/json';
import { authSettingsFromEnv } from '../auth/settings.ts';

export const OPENAPI_DOCUMENTS = Symbol('dozor.openapi.documents');

export type OpenApiDocuments = Readonly<Record<Audience, JsonObject>>;

/**
 * The origin written into `servers` of the documents: PUBLIC_URL, the origin the API is reached at from the Internet (the same
 * assumption as the Telegram webhooks and the pairing code), read and checked by the auth settings (https, or http on loopback;
 * an origin only). Without it the production origin of @dozor/openapi. Never the Host header of a request: that is the client's.
 */
export function documentOrigin(env: Readonly<Record<string, string | undefined>>): string {
  // Only PUBLIC_URL is passed on: the other variables of the auth settings (SMTP, OAuth) are the auth module's to judge.
  return authSettingsFromEnv({ PUBLIC_URL: env['PUBLIC_URL'] }).publicUrl ?? DEFAULT_ORIGIN;
}

export function buildDocuments(origin: string): OpenApiDocuments {
  return {
    public: buildOpenApiDocument({ audience: 'public', origin }),
    all: buildOpenApiDocument({ audience: 'all', origin }),
  };
}
