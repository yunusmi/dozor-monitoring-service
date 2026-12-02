import { describe, expect, it } from 'vitest';
import { ByteSink } from './bytes.ts';

describe('collected bytes', () => {
  it('are the received ones, whatever the pieces', () => {
    const whole = Buffer.from(Array.from({ length: 100_000 }, (_v, i) => i % 251));
    const sink = new ByteSink(whole.length);
    for (let at = 0; at < whole.length; at += 777) expect(sink.push(whole.subarray(at, at + 777))).toBe(true);
    expect(sink.bytes().equals(whole)).toBe(true);
  });
  it('end exactly at the limit, and what does not fit is not added', () => {
    const sink = new ByteSink(40_000);
    expect(sink.push(Buffer.alloc(39_999, 1))).toBe(true);
    expect(sink.push(Buffer.alloc(2, 2))).toBe(false);
    expect(sink.length).toBe(39_999);
    expect(sink.push(Buffer.alloc(1, 3))).toBe(true);
    expect(sink.push(Buffer.alloc(1, 4))).toBe(false);
    expect([sink.length, sink.bytes().at(-1)]).toEqual([40_000, 3]);
  });
  it('are copies: the buffer of the sender may be used again', () => {
    const sink = new ByteSink(10);
    const chunk = Buffer.from('abc');
    sink.push(chunk);
    chunk.fill('x');
    expect(sink.bytes().toString()).toBe('abc');
  });
});
