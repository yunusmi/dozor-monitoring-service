import { describe, expect, it } from 'vitest';
import { discoveriesOf } from './discoveries.ts';

describe('the list of discovered services as it is stored (T-252)', () => {
  it('puts hosts in lower case, merges repeats and orders by host, port and kind', () => {
    expect(
      discoveriesOf([
        { kind: 'redis', host: 'B.local', port: 6379 },
        { kind: 'http', host: 'a.local', port: 80 },
        { kind: 'server', host: 'b.local', port: 6379 },
        { kind: 'redis', host: ' b.LOCAL ', port: 6379 },
        { kind: 'http', host: 'a.local', port: 8 },
      ]),
    ).toEqual({
      items: [
        { kind: 'http', host: 'a.local', port: 8 },
        { kind: 'http', host: 'a.local', port: 80 },
        { kind: 'redis', host: 'b.local', port: 6379 },
        { kind: 'server', host: 'b.local', port: 6379 },
      ],
      dropped: 1,
    });
  });

  it('leaves out what the table refuses: a host that is not an address or a name, a port out of range, an unknown kind', () => {
    const ok = { kind: 'postgres', host: '10.0.0.5', port: 5432 };
    const bad = [
      { ...ok, host: '' },
      { ...ok, host: '   ' },
      { ...ok, host: 'db local' },
      { ...ok, host: 'db/local' },
      { ...ok, host: 'бд.local' },
      { ...ok, host: 'İ' },
      { ...ok, host: 'a'.repeat(254) },
      { ...ok, port: 0 },
      { ...ok, port: 65536 },
      { ...ok, port: 1.5 },
      { ...ok, port: Number.NaN },
      { ...ok, kind: 'mysql' },
    ];
    expect(discoveriesOf([ok, ...bad])).toEqual({ items: [ok], dropped: bad.length });
    expect(discoveriesOf([{ ...ok, host: 'a'.repeat(253) }, { ...ok, port: 1 }, { ...ok, port: 65535 }, { ...ok, host: 'fe80::1%eth0' }]).items).toHaveLength(4);
  });

  it('keeps at most 1000', () => {
    const many = Array.from({ length: 1200 }, (_, i) => ({ kind: 'http', host: `h${String(i).padStart(4, '0')}`, port: 80 }));
    const list = discoveriesOf(many);
    expect(list.items).toHaveLength(1000);
    expect(list.dropped).toBe(200);
    expect(list.items[999]?.host).toBe('h0999');
    expect(discoveriesOf([])).toEqual({ items: [], dropped: 0 });
  });
});
