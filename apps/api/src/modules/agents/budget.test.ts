// The budget of an agent over time (pure): burst, rate, the bound of a pause against the agent's pong timeout.
import { describe, expect, it } from 'vitest';
import {
  AGENT_PONG_TIMEOUT_MS,
  AGENT_WINDOW_BYTES,
  AGENT_WINDOW_COUNT,
  AgentBudget,
  BURST_MS,
  BYTE_BURST,
  BYTES_PER_MINUTE,
  FRAME_BURST,
  FRAMES_PER_MINUTE,
  MAX_PAUSE_MS,
  MIN_PAUSE_MS,
} from './budget.ts';

const T0 = 1_000_000;

describe('the pause bound against the agent (T-218 review 1)', () => {
  it("the longest pause is at most a third of the agent's pong timeout (apps/agent DEFAULT_TIMINGS.pongTimeoutMs = 30 s)", () => {
    expect(AGENT_PONG_TIMEOUT_MS).toBe(30_000);
    expect(MAX_PAUSE_MS * 3).toBeLessThanOrEqual(AGENT_PONG_TIMEOUT_MS);
  });

  it("a whole window of the agent passes at the rate, after the longest pause, well within its pong timeout", () => {
    const windowMs = Math.max((AGENT_WINDOW_COUNT / FRAMES_PER_MINUTE) * 60_000, (AGENT_WINDOW_BYTES / BYTES_PER_MINUTE) * 60_000);
    expect(windowMs).toBeLessThan(4_000);
    expect(MAX_PAUSE_MS + windowMs).toBeLessThan(AGENT_PONG_TIMEOUT_MS / 2);
  });

  it('no debt short of the hard cap pauses longer than MAX_PAUSE_MS', () => {
    for (const size of [0, 2_000, 100_000, 512 * 1024]) {
      const budget = new AgentBudget(T0);
      let longest = 0;
      for (let i = 0; i < 100_000; i += 1) {
        const verdict = budget.take(size, T0);
        if (verdict === 'hard') break;
        longest = Math.max(longest, verdict);
      }
      expect(longest).toBeGreaterThan(MAX_PAUSE_MS * 0.9);
      expect(longest).toBeLessThanOrEqual(MAX_PAUSE_MS);
    }
  });
});

describe('the buckets', () => {
  it('a burst of frames is free, the frame that goes below zero pauses for the time its rate needs', () => {
    const budget = new AgentBudget(T0);
    for (let i = 0; i < Math.floor(FRAME_BURST); i += 1) expect(budget.take(10, T0)).toBe(0);
    // the debt of a part of one frame would need 3 ms: the shortest pause is MIN_PAUSE_MS (no pause and resume for every chunk)
    expect(budget.take(10, T0)).toBe(MIN_PAUSE_MS);
    // a deeper debt pauses for the time the rate needs
    for (let i = 0; i < 2000; i += 1) budget.take(10, T0);
    const debt = Math.floor(FRAME_BURST) + 2002 - FRAME_BURST;
    const verdict = budget.take(10, T0);
    expect(verdict).toBeGreaterThanOrEqual(Math.floor(debt * (60_000 / FRAMES_PER_MINUTE)));
    expect(verdict).toBeLessThanOrEqual(Math.ceil(debt * (60_000 / FRAMES_PER_MINUTE)) + 1);
    expect(verdict).toBeGreaterThan(MIN_PAUSE_MS);
  });

  it('bytes count: the byte burst, then a pause of the byte debt at the byte rate', () => {
    const budget = new AgentBudget(T0);
    const size = 500 * 1024;
    let frames = 0;
    while (budget.take(size, T0) === 0) frames += 1;
    expect(frames).toBe(Math.floor(BYTE_BURST / size));
  });

  it('the hard cap is a debt of a whole burst', () => {
    const budget = new AgentBudget(T0);
    let frames = 0;
    while (budget.take(0, T0) !== 'hard') frames += 1;
    expect(frames).toBe(Math.floor(2 * FRAME_BURST));
  });

  it('time refills at the rate, never above the burst; an agent at its rate never pauses', () => {
    const budget = new AgentBudget(T0);
    // ten minutes of 25,000 frames of 2 KiB a minute, evenly
    const every = 60_000 / FRAMES_PER_MINUTE;
    for (let i = 1; i <= 10 * FRAMES_PER_MINUTE; i += 1) expect(budget.take(2048, T0 + i * every)).toBe(0);
    expect(budget.full(T0 + 10 * 60_000 + BURST_MS)).toBe(true);
  });

  it('a replay at ten times the rate is metered to the rate: about burst + rate over a minute', () => {
    const budget = new AgentBudget(T0);
    let now = T0;
    let read = 0;
    while (now < T0 + 60_000) {
      const verdict = budget.take(100, now);
      if (verdict === 'hard') throw new Error('closed');
      read += 1;
      // the agent sends at ten times the rate; a pause holds it back
      now += verdict > 0 ? verdict : 60_000 / FRAMES_PER_MINUTE / 10;
    }
    expect(read).toBeGreaterThan(FRAMES_PER_MINUTE);
    expect(read).toBeLessThan(FRAMES_PER_MINUTE + FRAME_BURST + 100);
  });

  it('a clock that goes back, or is not a number, refills nothing; a size that is not a number counts as nothing', () => {
    const budget = new AgentBudget(T0);
    for (let i = 0; i < Math.ceil(FRAME_BURST); i += 1) budget.take(0, T0);
    expect(budget.take(0, T0 - 60_000)).toBeGreaterThan(0);
    expect(budget.take(0, Number.NaN)).toBeGreaterThan(0);
    expect(budget.full(Number.NaN)).toBe(false);
    const fresh = new AgentBudget(Number.NaN);
    expect(fresh.take(Number.NaN, T0)).toBe(0);
    expect(fresh.full(T0)).toBe(false);
  });
});
