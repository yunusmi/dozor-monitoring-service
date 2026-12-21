// The limits of a body in pieces as node:http hands them over. How many pieces a server can cause depends on Node (one per
// HTTP chunk up to Node 22, one per socket read from Node 26 on), so the limit is tested here, without a server.
import { describe, expect, it } from 'vitest';
import { BodyLimit, MAX_CHUNKS } from './http.ts';

const yes = (): boolean => true;
const no = (): boolean => false;

describe('a body in pieces', () => {
  it('exactly at the limit of pieces is read, one piece more is a wrong answer', () => {
    const body = new BodyLimit(MAX_CHUNKS + 10, yes);
    const one = Buffer.from('a');
    for (let i = 0; i < MAX_CHUNKS; i += 1) expect(body.add(one)).toBeNull();
    expect(body.bytes().length).toBe(MAX_CHUNKS);
    // the beginning of the right answer makes no difference: many pieces are never a limit of the checker
    expect(body.add(one)).toMatchObject({ code: 'bad_response', params: { what: 'chunks' } });
  });

  it('empty pieces count as pieces', () => {
    const body = new BodyLimit(10, yes);
    for (let i = 0; i < MAX_CHUNKS; i += 1) body.add(Buffer.alloc(0));
    expect(body.add(Buffer.alloc(0))).toMatchObject({ code: 'bad_response', params: { what: 'chunks' } });
  });

  it('exactly at the limit of bytes is read, one byte more is cut there', () => {
    const body = new BodyLimit(10, yes);
    expect(body.add(Buffer.from('12345'))).toBeNull();
    expect(body.add(Buffer.from('67890'))).toBeNull();
    expect(body.bytes().toString()).toBe('1234567890');
    expect(body.add(Buffer.from('x'))).toMatchObject({ code: 'too_large', params: { max_bytes: 10 } });
    expect(body.bytes().toString()).toBe('1234567890');
  });

  it('over the limit of bytes: too large for the right answer, a wrong answer for anything else', () => {
    const seen: string[] = [];
    const right = new BodyLimit(4, (start) => {
      seen.push(start.toString());
      return true;
    });
    expect(right.add(Buffer.from('abcdef'))).toMatchObject({ code: 'too_large', params: { max_bytes: 4 } });
    // the question is asked about the bytes up to the limit, the part that fits is kept
    expect(seen).toEqual(['abcd']);
    expect(new BodyLimit(4, no).add(Buffer.from('abcdef'))).toMatchObject({ code: 'bad_response', params: { what: 'size' } });
  });

  it('a piece over both limits is a limit of bytes', () => {
    const body = new BodyLimit(MAX_CHUNKS, no);
    for (let i = 0; i < MAX_CHUNKS; i += 1) body.add(Buffer.from('a'));
    expect(body.add(Buffer.from('b'))).toMatchObject({ code: 'bad_response', params: { what: 'size' } });
  });
});
