// Per source: how an uploaded export is read, which requests a URL import makes, and how the documents become a discovery.
import type { IMPORT_SOURCES } from '@dozor/contracts/imports';
import { fetchText, type FetchSettings } from './fetch.ts';
import { discoverGrafana } from './grafana.ts';
import { discoverKuma } from './kuma.ts';
import { FETCH_LIMITS, FILE_LIMITS, MAX_PLANNED } from './limits.ts';
import { FormatError, type Json, parseExport } from './json.ts';
import type { Discovery } from './model.ts';
import { discoverPagerDuty, fetchPagerDuty } from './pagerduty.ts';
import { discoverPrometheus, newRead, readPrometheus } from './prometheus.ts';

export type Source = (typeof IMPORT_SOURCES)[number];

function only(docs: readonly Json[]): Json {
  const [doc] = docs;
  if (doc === undefined || docs.length !== 1) throw new FormatError('wrong_source');
  return doc;
}

/** The discovery of an uploaded export. Throws FormatError. */
export function discoverFile(source: Source, file: string): Discovery {
  const doc = parseExport(file, FILE_LIMITS);
  return discoverDocuments(source, [doc]);
}

/** The discovery of the documents of a source (one upload, or the answers of a URL import). */
export function discoverDocuments(source: Source, docs: readonly Json[]): Discovery {
  const discovery = discoverBySource(source, docs);
  if (discovery.services.length + discovery.schedules.length + discovery.policies.length > MAX_PLANNED) {
    throw new FormatError('too_many_objects', `the export would create more than ${String(MAX_PLANNED)} objects at once: import it in parts`);
  }
  return discovery;
}

function discoverBySource(source: Source, docs: readonly Json[]): Discovery {
  switch (source) {
    case 'uptime-kuma':
      return discoverKuma(only(docs));
    case 'grafana':
      return discoverGrafana(only(docs));
    case 'prometheus': {
      const read = newRead();
      for (const doc of docs) readPrometheus(doc, read);
      return discoverPrometheus(read);
    }
    case 'pagerduty':
      return discoverPagerDuty(docs);
  }
}

/** Whether a source can be read from a URL at all (Uptime Kuma has no HTTP API for its monitors). */
export const fetchable = (source: Source): boolean => source !== 'uptime-kuma';

const base = (url: string): string => url.replace(/\/+$/, '');

/** The documents of a URL import (step 2 of the request: no transaction). Throws FetchError or FormatError only. */
export async function fetchDocuments(settings: FetchSettings, source: Source, url: string, token: string | undefined, signal: AbortSignal): Promise<Json[]> {
  const get = async (path: string, headers: Readonly<Record<string, string>>): Promise<Json> =>
    parseExport(await fetchText(settings, { url: `${base(url)}${path}`, headers: { accept: 'application/json', ...headers } }, signal), FETCH_LIMITS);
  const bearer: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` };
  switch (source) {
    case 'grafana':
      return [await get('/api/v1/provisioning/alert-rules', bearer)];
    case 'prometheus':
      return [await get('/api/v1/rules', bearer), await get('/api/v1/targets?state=active', bearer)];
    case 'pagerduty':
      return fetchPagerDuty(get, token);
    case 'uptime-kuma':
      throw new FormatError('wrong_source');
  }
}
