import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { getViteConfig } from 'astro/config';
import { createServer } from 'vite';
import { expect, it, vi } from 'vitest';

it('explains the bare status origin in both languages without looking up any tenants', async () => {
  const config = await getViteConfig({
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    logLevel: 'error',
  })({ command: 'serve', mode: 'test' });
  const server = await createServer(config);
  try {
    const container = await AstroContainer.create();
    const { default: page } = (await server.ssrLoadModule('/src/pages/index.astro')) as {
      default: Parameters<typeof container.renderToResponse>[0];
    };
    const fetch = vi.fn(() => { throw Error('Unexpected API request'); });
    vi.stubGlobal('fetch', fetch);
    for (const [query, explanation, label] of [
      ['', 'Публичные статус-страницы компаний', 'Что такое Dozor'],
      ['?lang=en', 'Public status pages for companies', 'What is Dozor'],
    ] as const) {
      const request = new Request('https://status.dozor.run/' + query);
      const response = await container.renderToResponse(page, { request });
      const html = await response.text();
      expect(response.status).toBe(404);
      expect(html).toContain(explanation);
      expect(html).toContain('status.company.io');
      expect(html).toContain('status.dozor.run/company');
      expect(html).toContain('href="https://dozor.run">' + label);
      expect(html).not.toMatch(/acme|nobody-here|<script|class="dzl/i);
    }
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    await server.close();
  }
}, 60_000);
