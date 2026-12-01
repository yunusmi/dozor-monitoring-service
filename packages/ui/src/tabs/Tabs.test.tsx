// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Tabs, type TabItem } from './index';

afterEach(cleanup);

const items: TabItem[] = [
  { id: 'e', label: 'Endpoints', panel: <p>endpoints panel</p> },
  { id: 'd', label: 'Deps', panel: <p>deps panel</p>, disabled: true },
  { id: 's', label: 'SSL', panel: <p>ssl panel</p> },
  { id: 'h', label: 'History', panel: <p>history panel</p> },
];

function Controlled({ initial = 'e' }: { initial?: string }) {
  const [v, setV] = useState(initial);
  return <Tabs items={items} value={v} onChange={setV} label="Service" />;
}

describe('Tabs', () => {
  it('has tablist/tab/tabpanel semantics wired together', () => {
    render(<Controlled />);
    expect(screen.getByRole('tablist', { name: 'Service' })).not.toBeNull();
    const tab = screen.getByRole('tab', { name: 'Endpoints' });
    expect(tab.getAttribute('aria-selected')).toBe('true');
    const panel = screen.getByRole('tabpanel');
    expect(panel.getAttribute('aria-labelledby')).toBe(tab.id);
    expect(tab.getAttribute('aria-controls')).toBe(panel.id);
    expect(screen.getByText('endpoints panel')).not.toBeNull();
    expect(screen.queryByText('ssl panel')).toBeNull();
  });

  it('only the selected tab is in the Tab order (roving tabindex)', () => {
    render(<Controlled />);
    const indexes = screen.getAllByRole('tab').map((t) => t.getAttribute('tabindex'));
    expect(indexes).toEqual(['0', '-1', '-1', '-1']);
  });

  it('ArrowRight/Left move, select and skip disabled tabs, wrapping around', () => {
    render(<Controlled />);
    const first = screen.getByRole('tab', { name: 'Endpoints' });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'SSL' }));
    expect(screen.getByText('ssl panel')).not.toBeNull();
    fireEvent.keyDown(document.activeElement ?? first, { key: 'ArrowRight' });
    fireEvent.keyDown(document.activeElement ?? first, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'History' }));
  });

  it('Home and End jump to the first and last enabled tab', () => {
    render(<Controlled initial="s" />);
    const ssl = screen.getByRole('tab', { name: 'SSL' });
    ssl.focus();
    fireEvent.keyDown(ssl, { key: 'End' });
    expect(screen.getByText('history panel')).not.toBeNull();
    fireEvent.keyDown(document.activeElement ?? ssl, { key: 'Home' });
    expect(screen.getByText('endpoints panel')).not.toBeNull();
  });

  it('click selects; a disabled tab does not', () => {
    const onChange = vi.fn();
    render(<Tabs items={items} value="e" onChange={onChange} label="x" />);
    fireEvent.click(screen.getByRole('tab', { name: 'Deps' }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'SSL' }));
    expect(onChange).toHaveBeenCalledWith('s');
  });

  it('an unknown value renders no panel but keeps the list reachable', () => {
    render(<Tabs items={items} value="nope" onChange={() => undefined} label="x" />);
    expect(screen.queryByRole('tabpanel')).toBeNull();
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('tabindex'))).toEqual(['0', '-1', '-1', '-1']);
  });

  it('an empty list does not crash on keys', () => {
    render(<Tabs items={[]} value="" onChange={() => undefined} label="x" />);
    fireEvent.keyDown(screen.getByRole('tablist'), { key: 'ArrowRight' });
    expect(screen.getByRole('tablist')).not.toBeNull();
  });
});
