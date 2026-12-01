// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Timeline, TimelineRow } from './index';

afterEach(cleanup);

describe('TimelineRow', () => {
  it('is a list of events with a machine-readable time', () => {
    render(
      <Timeline aria-label="History">
        <TimelineRow time="03:11:20" dateTime="2026-12-01T03:11:20Z" title="postgres-main: connection refused" detail="agent" tone="key" />
        <TimelineRow time="03:12:01" title="payments-api: 503" />
      </Timeline>,
    );
    expect(screen.getByRole('list', { name: 'History' })).not.toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('03:11:20').getAttribute('datetime')).toBe('2026-12-01T03:11:20Z');
    expect(screen.getByText('03:12:01').hasAttribute('datetime')).toBe(false);
  });

  it('key rows are marked, plain rows are not; the dot is decorative', () => {
    const { container } = render(<ul><TimelineRow time="1" title="a" tone="key" /><TimelineRow time="2" title="b" /></ul>);
    const rows = container.querySelectorAll('.dz-tl-row');
    expect(rows[0]?.className).toContain('dz-tl-key');
    expect(rows[1]?.className).not.toContain('dz-tl-key');
    expect(container.querySelector('.dz-tl-dot')?.getAttribute('aria-hidden')).toBe('true');
  });
});
