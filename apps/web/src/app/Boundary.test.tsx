import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Boundary } from './Boundary';
import { setErrorSink } from './report';

afterEach(cleanup);

function Bomb({ explode }: { explode: boolean }) {
  if (explode) throw new Error('bomb');
  return <p>fine</p>;
}

describe('Boundary', () => {
  it('shows the fallback, reports the error once, and gives the children another chance when resetKey changes', () => {
    const reported: unknown[] = [];
    const previous = setErrorSink((e) => reported.push(e));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const { rerender } = render(<Boundary resetKey="a" fallback={<p>fallback</p>}><Bomb explode /></Boundary>);
      expect(screen.getByText('fallback')).toBeTruthy();
      expect(reported).toHaveLength(1);
      // the same key: the failure stays (no retry loop on every render)
      rerender(<Boundary resetKey="a" fallback={<p>fallback</p>}><Bomb explode={false} /></Boundary>);
      expect(screen.getByText('fallback')).toBeTruthy();
      // another key (a new page): another chance
      rerender(<Boundary resetKey="b" fallback={<p>fallback</p>}><Bomb explode={false} /></Boundary>);
      expect(screen.getByText('fine')).toBeTruthy();
    } finally {
      spy.mockRestore();
      setErrorSink(previous);
    }
  });
});
