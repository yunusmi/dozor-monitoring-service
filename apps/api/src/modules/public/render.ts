// The badge (SVG) and the RSS feed of a page, as text. Every customer text is escaped for XML; nothing but the published data goes in.
import type { PublicIncident, PublicState } from '@dozor/contracts/public';
import type { z } from 'zod';
import { fit } from './rows.ts';

type State = z.infer<typeof PublicState>;

export function escapeXml(value: string): string {
  // Characters XML 1.0 does not allow are dropped, the five special ones escaped.
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/[<>&"']/g, (c) => `&#${String(c.charCodeAt(0))};`);
}

/** Open (not in the spec): the words and colours of the badge. English words, like shields.io badges. */
export const BADGE_LOOK: Readonly<Record<State, { readonly text: string; readonly color: string }>> = Object.freeze({
  operational: { text: 'operational', color: '#2e9e5b' },
  degraded: { text: 'degraded', color: '#d4a106' },
  partial_outage: { text: 'partial outage', color: '#e07b18' },
  major_outage: { text: 'major outage', color: '#d13b3b' },
  maintenance: { text: 'maintenance', color: '#3b7dd8' },
});

const width = (text: string): number => 10 + Math.ceil(text.length * 6.5);

export function renderBadge(label: string, state: State): string {
  const look = BADGE_LOOK[state];
  const shown = fit(label, 40);
  const left = escapeXml(shown);
  const right = escapeXml(look.text);
  const a = width(shown);
  const b = width(look.text);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${String(a + b)}" height="20" role="img" aria-label="${left}: ${right}">` +
    `<title>${left}: ${right}</title>` +
    `<rect width="${String(a)}" height="20" fill="#555"/><rect x="${String(a)}" width="${String(b)}" height="20" fill="${look.color}"/>` +
    `<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">` +
    `<text x="${String(a / 2)}" y="14">${left}</text><text x="${String(a + b / 2)}" y="14">${right}</text></g></svg>`
  );
}

export interface RssInput {
  readonly title: string;
  /** The public address of the page, or null when no address is configured. */
  readonly link: string | null;
  readonly incidents: readonly z.input<typeof PublicIncident>[];
}

/** RSS 2.0: one item per published update, newest first. */
export function renderRss(input: RssInput, now: Date): string {
  const link = input.link === null ? '' : `<link>${escapeXml(input.link)}</link>`;
  const items = input.incidents
    .flatMap((incident) => incident.updates.map((update, index) => ({ incident, update, index })))
    .sort((x, y) => Date.parse(y.update.at) - Date.parse(x.update.at))
    .slice(0, 200)
    .map(
      ({ incident, update, index }) =>
        `<item><title>${escapeXml(`${incident.title}: ${update.state}`)}</title><description>${escapeXml(update.message)}</description>` +
        `<pubDate>${new Date(update.at).toUTCString()}</pubDate><guid isPermaLink="false">${escapeXml(`${incident.id}/${String(incident.updates.length - index)}`)}</guid></item>`,
    )
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${escapeXml(input.title)}</title>${link}` +
    `<description>${escapeXml(input.title)}</description><lastBuildDate>${now.toUTCString()}</lastBuildDate>${items}</channel></rss>`
  );
}
