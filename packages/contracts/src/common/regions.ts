import type { Region } from './primitives.ts';

/**
 * Two independent regional contours (Q-10): users, sessions and data live in the region of the installation, and a
 * client talks to the host of its own region. There are no cross-region shapes. `POST /orgs` still carries `region`
 * (API.md); the server accepts only its own.
 */
export const REGION_HOSTS = { ru: 'ru.dozor.dev', eu: 'eu.dozor.dev' } as const satisfies Record<Region, string>;

export interface RegionEndpoints {
  readonly api: string;
  readonly publicApi: string;
  readonly ws: string;
  readonly agent: string;
}

/** The base addresses of a region: REST, public status API, WebSocket and the agent gateway. */
export function regionEndpoints(region: Region): RegionEndpoints {
  const host = REGION_HOSTS[region];
  return { api: `https://${host}/api/v1`, publicApi: `https://${host}/public/v1`, ws: `wss://${host}/ws`, agent: `wss://${host}/agent` };
}
