// T-433: the pure part of the chat confirmation of a channel on the shared bot (chatProof.ts) and the reading of its two answers
// (source.ts parseChatProofCode, parseChatProofStates).
import { describe, expect, it } from 'vitest';
import { CHAT_PROOF_FALLBACK_MS, CHAT_PROOF_MAX_MS, proofDeadline, proofProgress, statesById, unconfirmedChannels, usesSharedBot, type IssuedProof } from './chatProof';
import { FAKE_CHANNELS } from './fake';
import { parseChatProofCode, parseChatProofStates, type ChannelView, type ChatProofStateView } from './source';

const NOW = Date.parse('2026-12-23T10:00:00.000Z');
const CODE = 'A'.repeat(59) + 'w';
const ID = '00000000-0000-4000-8000-000000000002';

describe('proofDeadline: the server expiry is a hint', () => {
  it('the server expiry within the longest life is kept', () => {
    expect(proofDeadline(NOW + 60_000, NOW)).toBe(NOW + 60_000);
    expect(proofDeadline(NOW + CHAT_PROOF_MAX_MS, NOW)).toBe(NOW + CHAT_PROOF_MAX_MS);
  });
  it('a later one (a slow client clock) is cut to the longest life', () => {
    expect(proofDeadline(NOW + CHAT_PROOF_MAX_MS + 1, NOW)).toBe(NOW + CHAT_PROOF_MAX_MS);
    expect(proofDeadline(NOW + 86_400_000, NOW)).toBe(NOW + CHAT_PROOF_MAX_MS);
  });
  it('none, one exactly now, one in the past (a fast client clock) or NaN: the shorter fallback life', () => {
    for (const at of [null, NOW, NOW - 1, Number.NaN, Number.POSITIVE_INFINITY]) expect(proofDeadline(at, NOW), String(at)).toBe(NOW + CHAT_PROOF_FALLBACK_MS);
  });
});

const issued = (over: Partial<IssuedProof> = {}): IssuedProof => ({
  url: `https://t.me/dozor_test_bot?startgroup=${CODE}`,
  command: `/start@dozor_test_bot ${CODE}`,
  deadline: NOW + CHAT_PROOF_MAX_MS,
  expiresAt: NOW + CHAT_PROOF_MAX_MS,
  confirmedBefore: null,
  readBefore: 3,
  ...over,
});
const state = (over: Partial<ChatProofStateView> = {}): ChatProofStateView => ({
  channelId: ID,
  confirmed: false,
  confirmedAt: null,
  chatTitle: null,
  chatType: null,
  codeExpiresAt: NOW + CHAT_PROOF_MAX_MS,
  ...over,
});

describe('proofProgress: what a read after the issue says about the code shown', () => {
  it('the code still pending (same expiry), or the channel not listed: waiting', () => {
    expect(proofProgress(issued(), state())).toEqual({ kind: 'waiting' });
    expect(proofProgress(issued(), undefined)).toEqual({ kind: 'waiting' });
  });

  it('a new confirmation: the chat as Telegram named it', () => {
    const read = state({ confirmed: true, confirmedAt: NOW + 5_000, chatTitle: 'Ops', chatType: 'group', codeExpiresAt: null });
    expect(proofProgress(issued(), read)).toEqual({ kind: 'confirmed', title: 'Ops', type: 'group' });
  });

  it('the chat confirmed BEFORE the code stays confirmed while the code waits: not a confirmation of this code', () => {
    const before = NOW - 3_600_000;
    expect(proofProgress(issued({ confirmedBefore: before }), state({ confirmed: true, confirmedAt: before, chatTitle: 'Old' }))).toEqual({ kind: 'waiting' });
    // the code is used up (voided by wrong codes) and the old chat is still the confirmed one: the code is dead, nothing new is claimed
    expect(proofProgress(issued({ confirmedBefore: before }), state({ confirmed: true, confirmedAt: before, codeExpiresAt: null }))).toEqual({ kind: 'dead' });
    // the old chat was replaced by a new confirmation
    expect(proofProgress(issued({ confirmedBefore: before }), state({ confirmed: true, confirmedAt: NOW + 1, codeExpiresAt: null, chatTitle: 'New' })).kind).toBe('confirmed');
  });

  it('the code gone without a confirmation (expired by the server, voided by wrong codes): dead', () => {
    expect(proofProgress(issued(), state({ codeExpiresAt: null }))).toEqual({ kind: 'dead' });
  });

  it('another expiry: a newer code was issued, this one stopped working', () => {
    expect(proofProgress(issued(), state({ codeExpiresAt: NOW + CHAT_PROOF_MAX_MS + 1 }))).toEqual({ kind: 'dead' });
    // an unreadable expiry of this code cannot be compared: still waiting
    expect(proofProgress(issued({ expiresAt: null }), state({ codeExpiresAt: NOW + 1 }))).toEqual({ kind: 'waiting' });
  });

  it('confirmed without a time is not believed (fails closed)', () => {
    expect(proofProgress(issued(), state({ confirmed: true, confirmedAt: null, codeExpiresAt: null }))).toEqual({ kind: 'dead' });
  });
});

describe('unconfirmedChannels: the channels the shared bot sends nothing to', () => {
  const channel = (over: Partial<ChannelView>): ChannelView => {
    const base = FAKE_CHANNELS.find((c) => c.name === 'Telegram critical');
    if (base === undefined) throw new Error('fake channel');
    return { ...base, ...over };
  };
  const shared = channel({});
  const own = FAKE_CHANNELS.find((c) => c.name === 'Telegram alerts');
  if (own === undefined) throw new Error('fake channel');

  it('only enabled channels on the shared bot that the list names as unconfirmed', () => {
    expect(usesSharedBot(shared)).toBe(true);
    expect(usesSharedBot(own)).toBe(false);
    const states = statesById([state({ channelId: shared.id }), state({ channelId: own.id })]);
    expect(unconfirmedChannels([shared, own], states)).toEqual([shared]);
    expect(unconfirmedChannels([channel({ enabled: false })], states)).toEqual([]);
    expect(unconfirmedChannels([shared], statesById([state({ channelId: shared.id, confirmed: true, confirmedAt: NOW })]))).toEqual([]);
  });

  it('unknown is not claimed: no list, or a channel the list does not name', () => {
    expect(unconfirmedChannels([shared], null)).toEqual([]);
    expect(unconfirmedChannels([shared], statesById([]))).toEqual([]);
  });

  it('an id of another letter case is the same channel', () => {
    expect(unconfirmedChannels([channel({ id: shared.id.toUpperCase() })], statesById([state({ channelId: shared.id })]))).toHaveLength(1);
  });
});

describe('the chat-proof answers are read strictly', () => {
  const answer = (over: Record<string, unknown> = {}) => ({
    code: CODE,
    start_command: `/start@dozor_test_bot ${CODE}`,
    url: `https://t.me/dozor_test_bot?startgroup=${CODE}`,
    expires_at: '2026-12-23T10:10:00.000Z',
    ...over,
  });

  it('a code of the expected form', () => {
    expect(parseChatProofCode(answer())).toEqual({ url: `https://t.me/dozor_test_bot?startgroup=${CODE}`, command: `/start@dozor_test_bot ${CODE}`, expiresAt: NOW + 600_000 });
  });

  it.each([
    ['another host', { url: `https://evil.example/dozor_test_bot?startgroup=${CODE}` }],
    ['a javascript: URL', { url: `javascript:alert(1)//t.me/dozor_test_bot?startgroup=${CODE}` }],
    ['an extra parameter', { url: `https://t.me/dozor_test_bot?startgroup=${CODE}&x=1` }],
    ['start instead of startgroup', { url: `https://t.me/dozor_test_bot?start=${CODE}` }],
    ['another code in the link', { url: `https://t.me/dozor_test_bot?startgroup=${'B'.repeat(60)}` }],
    ['another code in the command', { start_command: `/start@dozor_test_bot ${'B'.repeat(60)}` }],
    ['another bot in the command', { start_command: `/start@other_test_bot ${CODE}` }],
    ['a command without the bot', { start_command: `/start ${CODE}` }],
    ['a short code', { code: 'A'.repeat(59), url: `https://t.me/dozor_test_bot?startgroup=${'A'.repeat(59)}`, start_command: `/start@dozor_test_bot ${'A'.repeat(59)}` }],
    ['a missing field', { code: undefined }],
  ])('refused: %s', (_name, over) => {
    expect(() => parseChatProofCode(answer(over))).toThrow(TypeError);
  });

  it('the list: ids in lower case, an unknown chat type is none, a long title is cut, times in ms', () => {
    const states = parseChatProofStates({
      items: [
        { channel_id: ID.toUpperCase(), confirmed: true, confirmed_at: '2026-12-23T10:00:00.000Z', chat_title: 'т'.repeat(300), chat_type: 'forum', code_expires_at: null },
        { channel_id: ID, confirmed: false, confirmed_at: null, chat_title: null, chat_type: null, code_expires_at: '2026-12-23T10:10:00.000Z' },
      ],
    });
    expect(states[0]).toEqual({ channelId: ID, confirmed: true, confirmedAt: NOW, chatTitle: 'т'.repeat(128), chatType: null, codeExpiresAt: null });
    expect(states[1]).toEqual({ channelId: ID, confirmed: false, confirmedAt: null, chatTitle: null, chatType: null, codeExpiresAt: NOW + 600_000 });
  });

  it('a list of another form is refused', () => {
    expect(() => parseChatProofStates({ items: [{ channel_id: ID }] })).toThrow(TypeError);
    expect(() => parseChatProofStates([])).toThrow(TypeError);
  });
});
