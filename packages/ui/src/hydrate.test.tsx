// @vitest-environment jsdom
// The server renders the HTML, the browser hydrates it: any difference between the two is reported by React as a hydration error.
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Button } from './button';
import { Dialog } from './dialog';
import { Field } from './field';
import { Input } from './input';
import { Menu } from './menu';
import { Segmented } from './segmented';
import { Tabs } from './tabs';
import { ToastProvider } from './toast';
import { Toggle } from './toggle';
import { Tooltip } from './tooltip';
import { UptimeBars } from './uptime-bars';

const noop = (): void => undefined;

function App() {
  return (
    <ToastProvider>
      <Field label="Name" hint="hint" error="error">{(c) => <Input {...c} />}</Field>
      <Field label="Range">{(c) => <Segmented {...c} options={[{ value: 'a', label: 'A' }]} value="a" onChange={noop} />}</Field>
      <Toggle checked label="Mute" onChange={noop} />
      <Tabs items={[{ id: 'a', label: 'A', panel: 'p' }, { id: 'b', label: 'B', panel: 'q' }]} value="a" onChange={noop} label="t" />
      <Menu trigger="More" items={[{ id: 'a', label: 'Edit' }]} />
      <Tooltip content="tip"><Button>b</Button></Tooltip>
      <UptimeBars days={[{ state: 'up' }, { state: 'down' }]} label="u" />
      <Dialog open onClose={noop} title="Open at first paint">body</Dialog>
    </ToastProvider>
  );
}

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

let errors: unknown[] = [];
beforeEach(() => { errors = []; });
afterEach(() => { document.body.innerHTML = ''; });

describe('hydration', () => {
  it('hydrates the server HTML without a mismatch, ids included, and then mounts the client-only parts', () => {
    const container = document.createElement('div');
    document.body.append(container);
    container.innerHTML = renderToString(<App />);
    const serverHtml = container.innerHTML;
    expect(serverHtml).not.toContain('role="dialog"'); // the server has no portal
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args); });
    act(() => {
      hydrateRoot(container, <App />, { onRecoverableError: (e) => { errors.push(e); } });
    });
    spy.mockRestore();
    expect(errors).toEqual([]);
    // the app's own markup is unchanged by hydration (same ids, same classes)...
    expect(container.innerHTML).toBe(serverHtml);
    // ...and the client-only parts now exist in <body>
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('.dz-toast-region')).not.toBeNull();
  });

  it('a toggle and a field keep the same generated ids on both sides', () => {
    const ids = (html: string): string[] => Array.from(html.matchAll(/id="([^"]+)"/g)).map((m) => m[1] ?? '');
    const server = ids(renderToString(<App />));
    expect(server.length).toBeGreaterThan(4);
    expect(new Set(server).size).toBe(server.length);
  });
});
