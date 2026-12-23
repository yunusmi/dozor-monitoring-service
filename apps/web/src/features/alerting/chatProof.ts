// G3: the chat of a telegram channel on the shared Dozor bot (T-433; API T-372, owner answer to Q-114, source.ts point 6c).
// Pure functions; ChatProofPanel.tsx renders them. The shared bot writes only to a chat in which a one-time code of the channel was
// posted; the screen issues the code, shows how to post it, and reads GET /telegram/chat-proofs until the chat is confirmed.
import type { messages } from './messages';
import type { ChannelView, ChatProofStateView } from './source';

/**
 * INTERIM mirror of the API's CHAT_PROOF_TTL_MS (apps/api telegram chat-proof.ts, 10 minutes): the longest life a shown code may have,
 * whatever `expires_at` says (a client clock that runs slow would keep a dead code on the screen).
 */
export const CHAT_PROOF_MAX_MS = 10 * 60_000;
/** The life of a code whose `expires_at` is missing or not ahead of the client clock (a fast clock): shorter than the server's. */
export const CHAT_PROOF_FALLBACK_MS = 5 * 60_000;
/**
 * INTERIM mirror of the API's CHAT_PROOF_MAX_ATTEMPTS: wrong codes for the channel before its code is voided. The API does not say how
 * many are left, so the screen names the limit only.
 */
export const CHAT_PROOF_MAX_ATTEMPTS = 5;
/** How often the screen asks whether the chat is confirmed while a code waits in it. */
export const CHAT_PROOF_POLL_MS = 3_000;

/**
 * When a code issued at `now` (client clock) stops being shown. `expiresAt` is the SERVER's clock, so it is only a hint: none, or one
 * not ahead of `now`, gives now + CHAT_PROOF_FALLBACK_MS; otherwise `expiresAt`, cut to now + CHAT_PROOF_MAX_MS.
 */
export function proofDeadline(expiresAt: number | null, now: number): number {
  if (expiresAt === null || !Number.isFinite(expiresAt) || expiresAt <= now) return now + CHAT_PROOF_FALLBACK_MS;
  return Math.min(expiresAt, now + CHAT_PROOF_MAX_MS);
}

/** What the panel remembers of the code it shows. */
export interface IssuedProof {
  readonly url: string;
  readonly command: string;
  /** Client clock: the code is erased then (proofDeadline). */
  readonly deadline: number;
  /** The server's `expires_at` of THIS code (ms); null when unreadable. A list with another expiry means a newer code. */
  readonly expiresAt: number | null;
  /** `confirmed_at` of the channel read right BEFORE the issue (null: none). A confirmation is new only when it differs. */
  readonly confirmedBefore: number | null;
  /** The number of the last read of GET /telegram/chat-proofs started before the issue answered: only later reads say anything. */
  readonly readBefore: number;
}

export type ProofProgress =
  /** Not posted yet (or the list does not say). */
  | { readonly kind: 'waiting' }
  /** This code confirmed a chat: its title and type, as Telegram sent them. */
  | { readonly kind: 'confirmed'; readonly title: string | null; readonly type: ChatProofStateView['chatType'] }
  /** The code no longer works and confirmed nothing: expired by the server's clock, replaced by a newer code, or voided by wrong codes. */
  | { readonly kind: 'dead' };

/**
 * What a read of the list says about the code shown. `state` = the channel's item of a read started AFTER the issue answered (the caller
 * checks the read number; an older read knows nothing of this code). A confirmation counts only when `confirmed_at` is new: an earlier
 * chat stays confirmed while a code waits. Any new confirmation counts (also one by a still newer code): the chat moved either way, and
 * the form must read the channel again.
 */
export function proofProgress(issued: IssuedProof, state: ChatProofStateView | undefined): ProofProgress {
  // not listed: the channel got a bot of its own, went, or is past the cap of the list; nothing is claimed
  if (state === undefined) return { kind: 'waiting' };
  if (state.confirmed && state.confirmedAt !== null && state.confirmedAt !== issued.confirmedBefore) {
    return { kind: 'confirmed', title: state.chatTitle, type: state.chatType };
  }
  // used up without a new confirmation: expired by the server's clock or voided by wrong codes
  if (state.codeExpiresAt === null) return { kind: 'dead' };
  // a code with another expiry waits: somebody issued a newer one, and this one stopped working
  if (issued.expiresAt !== null && state.codeExpiresAt !== issued.expiresAt) return { kind: 'dead' };
  return { kind: 'waiting' };
}

/** A telegram channel without its own bot token goes through the shared Dozor bot (Q-11), whose chat must be confirmed (Q-114). */
export const usesSharedBot = (c: ChannelView): boolean => c.config.type === 'telegram' && c.config.botToken === null;

/** A channel type this client knows; anything else is shown as "another channel". */
export function knownType(type: string): 'telegram' | 'email' | 'webhook' | 'push' | 'unknown' {
  return type === 'telegram' || type === 'email' || type === 'webhook' || type === 'push' ? type : 'unknown';
}

/**
 * The quiet second line of a channel: its type and where it sends; never a secret value, never a full webhook URL. Shared by the
 * settings (G3) and step 4 of the onboarding; kept here, free of React, so the onboarding does not load the settings page.
 */
export function channelDetail(t: ReturnType<typeof messages.useT>, c: ChannelView): string {
  const parts: string[] = [t(`type_${knownType(c.type)}`)];
  const cfg = c.config;
  if (cfg.type === 'telegram') {
    if (cfg.chatId !== '') parts.push(cfg.chatId);
    if (cfg.topicId !== null) parts.push(t('topic', { id: cfg.topicId }));
    parts.push(cfg.botToken === null ? t('sharedBot') : t('ownBot'));
  } else {
    if (c.detail !== '') parts.push(c.detail);
    if (cfg.type === 'webhook' && cfg.hmacSecret !== null) parts.push(t('hmacSigned'));
  }
  return parts.join(' · ');
}

/** The states of the list by channel id (lower case). */
export function statesById(items: readonly ChatProofStateView[]): ReadonlyMap<string, ChatProofStateView> {
  return new Map(items.map((i) => [i.channelId, i]));
}

/**
 * Enabled channels on the shared bot whose chat is known NOT to be confirmed: the shared bot sends them nothing. A channel the list does
 * not name (not read yet, or past its cap) is not counted: unknown is not claimed as unconfirmed.
 */
export function unconfirmedChannels(channels: readonly ChannelView[], states: ReadonlyMap<string, ChatProofStateView> | null): ChannelView[] {
  if (states === null) return [];
  return channels.filter((c) => c.enabled && usesSharedBot(c) && states.get(c.id.toLowerCase())?.confirmed === false);
}
