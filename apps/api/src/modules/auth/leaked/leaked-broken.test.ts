// A broken bundled list fails every check (fail closed) and is decoded only once.
import { describe, expect, it, vi } from 'vitest';
import { newPasswordProblem } from '../passwords.ts';
import { bundledLeakedList, isLeakedPassword, LeakedListError } from './leaked.ts';

vi.mock('./list.data.ts', () => ({
  LEAKED_LIST: { placeholder: false, source: 'test', sha256: '0'.repeat(64), entries: 3, gzip: Buffer.from('not gzip at all!').toString('base64') },
}));

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return null;
}

describe('a broken bundled list', () => {
  it('throws the same error on every use, never answers "not leaked"', () => {
    const first = caught(bundledLeakedList);
    expect(first).toBeInstanceOf(LeakedListError);
    expect(caught(bundledLeakedList)).toBe(first);
    expect(() => isLeakedPassword('correct horse battery staple')).toThrow(LeakedListError);
    expect(() => newPasswordProblem('correct horse battery staple', 'a@example.com')).toThrow(LeakedListError);
  });
});
