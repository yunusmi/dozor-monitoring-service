import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const useBlocker = vi.fn<(opts: unknown) => unknown>();
vi.mock('@tanstack/react-router', () => ({ useBlocker: (opts: unknown): unknown => useBlocker(opts) }));

import { useLeaveGuard } from './leave-guard';

type Opts = { shouldBlockFn: () => boolean; enableBeforeUnload: () => boolean; withResolver: boolean };

describe('useLeaveGuard', () => {
  beforeEach(() => { useBlocker.mockReset(); useBlocker.mockReturnValue({ status: 'idle' }); });

  it('reads dirty at the moment of leaving, for navigation and for beforeunload', () => {
    const { rerender } = renderHook(({ dirty }) => useLeaveGuard(dirty), { initialProps: { dirty: false } });
    const opts = useBlocker.mock.calls[0]![0] as Opts;
    expect(opts.withResolver).toBe(true);
    expect(opts.shouldBlockFn()).toBe(false);
    rerender({ dirty: true });
    expect(opts.shouldBlockFn()).toBe(true);
    expect(opts.enableBeforeUnload()).toBe(true);
  });
});
