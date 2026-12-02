// The pure parts of the browser harness: no browser is started here.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupRun, pageHtml, sortBuilds } from './chromium';

afterEach(() => { cleanupRun(); });

describe('browser harness', () => {
  it('builds are compared as numbers: 1255 beats 999, and names that are not chromium-<digits> are ignored', () => {
    expect(sortBuilds(['chromium-999', 'chromium-1255', 'chromium-1000', 'chromium_headless_shell-2000', 'chromium-1e3', 'firefox-1', 'chromium-'])).toEqual([
      'chromium-1255',
      'chromium-1000',
      'chromium-999',
    ]);
    expect(sortBuilds([])).toEqual([]);
  });

  it('the page is self-contained: the kit stylesheets are inlined and no external host is referenced', () => {
    const html = pageHtml({ body: '<p>x</p>' });
    expect(html).toContain('--color-bg');
    expect(html).not.toMatch(/https?:\/\//);
    expect(html).toContain('<p>x</p>');
  });

  it('a script error inside the page is reported as an error value, never swallowed', () => {
    const html = pageHtml({ body: '', script: 'throw new Error("boom")' });
    expect(html).toContain('__error');
  });

  it('cleanupRun is safe to call twice and when nothing was started', () => {
    expect(() => { cleanupRun(); cleanupRun(); }).not.toThrow();
  });
});
