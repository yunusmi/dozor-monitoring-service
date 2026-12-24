// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setLinkState } from '../api/link';
import type { FeatureRegistry } from '../features/registry';
import { AppServicesContext, type AppServices } from '../services';
import { StatusFavicon } from './favicon';

let open = 0;
const registry = (flag: boolean) =>
  ({ navigation: [{ id: 'incidents.nav', useBadge: () => (open > 0 ? open : undefined), ...(flag ? { openIncidents: true } : {}) }] }) as unknown as FeatureRegistry;

function mount(flag = true) {
  const services = { registry: registry(flag) } as unknown as AppServices;
  return render(<AppServicesContext value={services}><StatusFavicon /></AppServicesContext>);
}

const icon = (): string => document.head.querySelector<HTMLLinkElement>('link[rel="icon"][data-dozor-status]')?.getAttribute('href') ?? '';

beforeEach(() => {
  document.head.innerHTML = '<link rel="icon" href="/favicon.ico" sizes="32x32"><link rel="icon" href="/favicon-ok.svg" type="image/svg+xml" data-dozor-status="ok">';
  document.title = 'Обзор · Dozor';
  open = 0;
  setLinkState('unknown');
});
afterEach(() => {
  cleanup();
  setLinkState('unknown');
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
});

describe('T-483: the live favicon', () => {
  it('quiet: the ok icon and the plain title', () => {
    mount();
    expect(icon()).toBe('/favicon-ok.svg');
    expect(document.title).toBe('Обзор · Dozor');
  });

  it('open incidents: the incident icon and "(N)" in front of the title, back to ok and the plain title when the shell goes', async () => {
    open = 2;
    const view = mount();
    expect(icon()).toBe('/favicon-incident.svg');
    expect(document.title).toBe('(2) Обзор · Dozor');
    // a new page title keeps the counter
    document.title = 'Команда · Dozor';
    await act(async () => { await Promise.resolve(); });
    expect(document.title).toBe('(2) Команда · Dozor');
    view.unmount();
    expect(icon()).toBe('/favicon-ok.svg');
    expect(document.title).toBe('Команда · Dozor');
  });

  it('the live link lost (also told by the leader tab) or no network: the offline icon, whatever is open', () => {
    open = 1;
    mount();
    act(() => { setLinkState('down'); });
    expect(icon()).toBe('/favicon-offline.svg');
    act(() => { setLinkState('live'); });
    expect(icon()).toBe('/favicon-incident.svg');
    Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false });
    act(() => { window.dispatchEvent(new Event('offline')); });
    expect(icon()).toBe('/favicon-offline.svg');
  });

  it('index.html links the live svg icon, the .ico, the touch icon and the manifest, all files of public/', () => {
    const html = readFileSync(join(process.cwd(), 'index.html'), 'utf8');
    expect(html).toContain('<link rel="icon" href="/favicon-ok.svg" type="image/svg+xml" data-dozor-status="ok" />');
    expect(html).toContain('<meta name="theme-color" content="#161826" />');
    const linked = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((m) => m[1] ?? '');
    expect(linked).toEqual(['/favicon.ico', '/favicon-ok.svg', '/apple-touch-icon.png', '/site.webmanifest']);
    for (const file of linked) expect(existsSync(join(process.cwd(), 'public', file)), file).toBe(true);
    const manifest = JSON.parse(readFileSync(join(process.cwd(), 'public/site.webmanifest'), 'utf8')) as { icons: { src: string }[] };
    for (const i of manifest.icons) expect(existsSync(join(process.cwd(), 'public', i.src)), i.src).toBe(true);
    // the mails of the other task link these by https://app.dozor.run/brand/<file>
    for (const file of ['email-header-1200x200.png', 'email-footer-mark-36.png', 'signature-mark-88.png', 'sender-avatar-512.png']) {
      expect(existsSync(join(process.cwd(), 'public/brand', file)), file).toBe(true);
    }
  });

  it('only a badge marked openIncidents counts', () => {
    open = 4;
    mount(false);
    expect(icon()).toBe('/favicon-ok.svg');
    expect(document.title).toBe('Обзор · Dozor');
  });
});
