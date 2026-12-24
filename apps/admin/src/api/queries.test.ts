import { describe, expect, it } from 'vitest';
import { checkCursor, cursorsUpTo, nextCursor } from './queries';
import { AdminApiError } from './types';

const A = '0b6f2c1e-4444-4a8e-9a51-00000000000a';
const B = '0b6f2c1e-4444-4a8e-9a51-00000000000b';
const C = '0b6f2c1e-4444-4a8e-9a51-00000000000c';

describe('paging by cursor', () => {
  it('cursorsUpTo: the first page, "more", and a refetch of page i', () => {
    expect(cursorsUpTo(undefined, null)).toEqual([null]);
    expect(cursorsUpTo([null, A], B)).toEqual([null, A, B]);
    // A refetch of the second page: the third page's cursor is legitimately next, so it is not in the list.
    expect(cursorsUpTo([null, A, B], A)).toEqual([null, A]);
    expect(cursorsUpTo([null, A, B], null)).toEqual([null]);
  });

  it('checkCursor: a next_cursor already asked with refuses the page (fail closed), a new one or null passes', () => {
    expect(checkCursor({ nextCursor: B }, [null, A])).toEqual({ nextCursor: B });
    expect(checkCursor({ nextCursor: null }, [null, A])).toEqual({ nextCursor: null });
    for (const [next, asked] of [
      [A, [null, A]],
      [A, [null, A, B]],
      [C, [null, C]],
    ] as const) {
      expect(() => checkCursor({ nextCursor: next }, asked)).toThrow(AdminApiError);
      expect(() => checkCursor({ nextCursor: next }, asked)).toThrow('invalid_response');
    }
  });

  it('nextCursor never follows a cursor already asked with', () => {
    expect(nextCursor({ nextCursor: B }, [null, A])).toBe(B);
    expect(nextCursor({ nextCursor: A }, [null, A])).toBeUndefined();
    expect(nextCursor({ nextCursor: null }, [null])).toBeUndefined();
  });
});
