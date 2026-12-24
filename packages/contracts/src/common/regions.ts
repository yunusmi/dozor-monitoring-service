import { buildPath } from './endpoint.ts';
import type { Region } from './primitives.ts';

/** One hosted origin. Region remains part of the wire model for self-hosted installations. */
export const REGION_HOSTS = { ru: 'app.dozor.run', eu: 'app.dozor.run' } as const satisfies Record<Region, string>;

export interface RegionEndpoints {
  /** `https://<host>`: join it with the PATH OF A DESCRIPTOR, which already starts with `/api/v1` or `/public/v1`. */
  readonly origin: string;
  /** The REST prefix, for documentation and OpenAPI `servers`; do not put a descriptor path after it (it would repeat `/api/v1`). */
  readonly api: string;
  readonly publicApi: string;
  readonly ws: string;
  readonly agent: string;
}

/** The base addresses of a region: REST, public status API, WebSocket and the agent gateway. */
export function regionEndpoints(region: Region): RegionEndpoints {
  const host = REGION_HOSTS[region];
  return { origin: `https://${host}`, api: `https://${host}/api/v1`, publicApi: `https://${host}/public/v1`, ws: `wss://${host}/ws`, agent: `wss://${host}/agent` };
}

/** The full URL of a descriptor path in a region: the origin plus the filled path (the path already holds `/api/v1`). */
export function regionUrl(region: Region, path: string, params: Readonly<Record<string, string>> = {}): string {
  return regionEndpoints(region).origin + buildPath(path, params);
}
