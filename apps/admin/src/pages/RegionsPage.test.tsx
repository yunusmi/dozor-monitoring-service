import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeAdminApi } from '../api/fake';
import { normalizeRegions } from '../api/normalize';
import { open, signIn } from '../testing';

afterEach(cleanup);

const row = { region: 'eu', checks: 12, runs_per_minute: 3 };
const node = { name: 'probe-1', state: 'degraded', version: 'v1.0', checks_running: 2, queue_lag_ms: 10, last_seen_at: null };

describe('regions and probes', () => {
  it('distinguishes unmonitored probes from a confirmed empty list', async () => {
    const api = createFakeAdminApi();
    const get = vi.spyOn(api, 'regions').mockResolvedValue({ items: [{ ...row, probes: null }, { ...row, region: 'ru', probes: [] }] });
    await signIn(api);
    open('Регионы и пробы');
    expect(await screen.findByText('Данные о состоянии узлов пока не поступают.')).toBeTruthy();
    expect(screen.getByText('В регионе нет узлов.')).toBeTruthy();
    expect(get).toHaveBeenCalledOnce();
  });

  it('shows only recognized fields from a probe report', async () => {
    const api = createFakeAdminApi();
    vi.spyOn(api, 'regions').mockResolvedValue({ items: [{ ...row, probes: [{ ...node, details: 'private-details' }] }] });
    await signIn(api);
    open('Регионы и пробы');
    expect(await screen.findByText('probe-1')).toBeTruthy();
    expect(screen.getByText('Перебои')).toBeTruthy();
    expect(screen.getByText('v1.0')).toBeTruthy();
    expect(screen.queryByText('private-details')).toBeNull();
  });

  it('refuses malformed lists and treats bad measurements as unknown', () => {
    for (const probes of [undefined, [node, node], [{ ...node, name: 'x/y' }]]) {
      expect(() => normalizeRegions({ items: [{ ...row, probes }] })).toThrow();
    }
    const report = normalizeRegions({ items: [{ ...row, probes: [{ ...node, state: 'incorrect', checks_running: -1 }] }] });
    expect(report.items[0]?.probes?.[0]).toMatchObject({ state: 'unknown', checksRunning: null, queueLagMs: 10 });
  });
});
