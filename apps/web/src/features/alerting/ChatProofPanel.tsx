import { Banner } from '@dozor/ui/banner';
import { Button, ButtonLink } from '@dozor/ui/button';
import { CodeBlock } from '@dozor/ui/code-block';
import { TelegramLogo } from '@phosphor-icons/react/dist/ssr/TelegramLogo';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ApiError, isAbort, queryKey, useCompanyScope, useFormat } from '../../app/public';
import { CHAT_PROOF_MAX_ATTEMPTS, CHAT_PROOF_POLL_MS, proofDeadline, proofProgress, statesById, type IssuedProof } from './chatProof';
import { messages } from './messages';
import { isForbidden } from './problems';
import type { AlertingSource, ChannelView, ChatProofStateView, ChatType } from './source';

type T = ReturnType<typeof messages.useT>;

/** Every read of GET /telegram/chat-proofs gets the next number when it STARTS: a read numbered after an issue knows the new code. */
let reads = 0;

export interface ChatProofRead {
  /** The number of this read (see `reads`). */
  readonly seq: number;
  readonly items: readonly ChatProofStateView[];
}

/** One more try of a failed read, but not of an abort or a refusal. */
const readRetry = (n: number, e: unknown): boolean => !isAbort(e) && !isForbidden(e) && n < 1;

/** GET /telegram/chat-proofs, shared by the list of channels and the panel; `poll` while a code waits in a chat. */
export function useChatProofs(source: AlertingSource, { poll, enabled = true }: { readonly poll: boolean; readonly enabled?: boolean }) {
  const scope = useCompanyScope();
  return useQuery({
    enabled,
    queryKey: queryKey(scope, 'telegram-chat-proofs'),
    queryFn: async ({ signal }): Promise<ChatProofRead> => {
      reads += 1;
      const seq = reads;
      return { seq, items: await source.listChatProofs(signal) };
    },
    retry: readRetry,
    refetchInterval: poll ? CHAT_PROOF_POLL_MS : false,
  });
}

/** The word for the type of a confirmed chat. */
export function chatTypeText(t: T, type: ChatType | null): string {
  return type === null ? t('chatTypeOther') : t(`chatType_${type}`);
}

/** «Title» (type), or the type alone when Telegram sent no title. The title is chosen by the owner of the chat: text only. */
export function chatText(t: T, title: string | null, type: ChatType | null): string {
  return title === null ? chatTypeText(t, type) : t('chatNamed', { title, type: chatTypeText(t, type) });
}

type Outcome = { readonly kind: 'confirmed'; readonly title: string | null; readonly type: ChatType | null } | { readonly kind: 'dead' } | { readonly kind: 'expired' };
type IssueFailure = 'proofUnavailable' | 'proofForbidden' | 'proofGone' | 'proofNotNeeded' | 'proofFailed';

function failureOf(error: unknown): IssueFailure {
  if (error instanceof ApiError) {
    if (error.code === 'unavailable') return 'proofUnavailable';
    if (isForbidden(error)) return 'proofForbidden';
    if (error.code === 'not_found') return 'proofGone';
    // not a telegram channel, or a bot of its own: the stored channel is not what the dialog shows
    if (error.code === 'validation_failed') return 'proofNotNeeded';
  }
  return 'proofFailed';
}

export interface ChatProofPanelProps {
  source: AlertingSource;
  /** The stored channel, on the shared bot. */
  channel: ChannelView;
  /** Issue a code as soon as the panel opens (right after the channel was created, or the "confirm" button of the list). */
  issueNow: boolean;
  /** A read after the code says a chat was confirmed: the chat id (and topic) of the channel changed, the dialog reads it again. */
  onConfirmed: () => void;
  /** The channel went or does not need a code any more: the list is read again. */
  onStale: () => void;
  /** The client clock (tests). */
  clock?: () => number;
}

/**
 * G3: the chat of a channel on the shared bot (T-433, source.ts 6c). The code is a bearer credential until it is used: it lives only in
 * this component's state (not the query cache, not storage, not the URL) and is dropped when it expires, when the chat is confirmed,
 * when the code stops working, when it is hidden, on a new request and when the panel unmounts. While a code waits the list is read
 * every CHAT_PROOF_POLL_MS; only reads started after the code was issued are believed.
 */
export function ChatProofPanel({ source, channel, issueNow, onConfirmed, onStale, clock = Date.now }: ChatProofPanelProps) {
  const t = messages.useT();
  const format = useFormat();
  const client = useQueryClient();
  const scope = useCompanyScope();
  const headId = useId();
  const [issued, setIssued] = useState<IssuedProof | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [failure, setFailure] = useState<IssueFailure | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const started = useRef(false);
  const id = channel.id.toLowerCase();
  const proofs = useChatProofs(source, { poll: issued !== null });
  const data = proofs.data;
  const state = useMemo(() => (data === undefined ? undefined : statesById(data.items).get(id)), [data, id]);

  const issue = async (): Promise<void> => {
    controller.current?.abort();
    const mine = new AbortController();
    controller.current = mine;
    setBusy(true);
    setFailure(null);
    setOutcome(null);
    setIssued(null);
    setCopyFailed(false);
    try {
      // what was confirmed before this code: a later confirmation is new only when its time differs
      const before = statesById(await source.listChatProofs(mine.signal)).get(id);
      const confirmedBefore = before?.confirmed === true ? before.confirmedAt : null;
      const code = await source.issueChatProof(channel.id, mine.signal);
      if (mine.signal.aborted) return;
      setIssued({ url: code.url, command: code.command, deadline: proofDeadline(code.expiresAt, clock()), expiresAt: code.expiresAt, confirmedBefore, readBefore: reads });
      // a read that starts now knows the code (an earlier one in flight is cancelled); then the poll goes on
      void client.invalidateQueries({ queryKey: queryKey(scope, 'telegram-chat-proofs') });
    } catch (error) {
      if (isAbort(error) || mine.signal.aborted) return;
      const next = failureOf(error);
      setFailure(next);
      if (next === 'proofGone' || next === 'proofNotNeeded') onStale();
    } finally {
      if (!mine.signal.aborted) setBusy(false);
    }
  };
  const issueRef = useRef(issue);
  useEffect(() => { issueRef.current = issue; });

  // unmount (and the first pass of StrictMode): the request stops, its answer is never shown; a remount may issue again
  useEffect(() => () => { controller.current?.abort(); started.current = false; }, []);

  useEffect(() => {
    if (!issueNow || started.current) return;
    started.current = true;
    void issueRef.current();
  }, [issueNow]);

  useEffect(() => {
    if (issued === null) return;
    const timer = setTimeout(() => { setIssued(null); setOutcome({ kind: 'expired' }); }, Math.max(0, issued.deadline - clock()));
    return () => { clearTimeout(timer); };
  }, [issued, clock]);

  useEffect(() => {
    if (issued === null || data === undefined || data.seq <= issued.readBefore) return;
    const progress = proofProgress(issued, statesById(data.items).get(id));
    if (progress.kind === 'waiting') return;
    setIssued(null);
    setOutcome(progress);
    if (progress.kind === 'confirmed') onConfirmed();
  }, [issued, data, id, onConfirmed]);

  const confirmed = state?.confirmed === true;
  const issueLabel = confirmed || outcome?.kind === 'confirmed' ? t('proofIssueOther') : outcome === null ? t('proofIssue') : t('proofIssueAgain');

  return (
    <section className="al-proof" aria-labelledby={headId}>
      <h3 id={headId} className="al-proof-title"><TelegramLogo size={16} aria-hidden="true" />{t('proofTitle')}</h3>
      <div role="status" className="al-proof-status">
        {outcome?.kind === 'confirmed' ? (
          <p className="al-proof-ok">{t('proofConfirmedNow', { chat: chatText(t, outcome.title, outcome.type) })}</p>
        ) : outcome?.kind === 'dead' ? (
          <p>{t('proofDead')}</p>
        ) : outcome?.kind === 'expired' ? (
          <p>{t('proofExpired')}</p>
        ) : null}
      </div>
      {outcome?.kind !== 'confirmed' && (
        confirmed && state !== undefined ? (
          <p className="al-quiet">{t('proofConfirmedChat', { chat: chatText(t, state.chatTitle, state.chatType) })}</p>
        ) : state?.confirmed === false ? (
          <p className="al-proof-problem">{t('proofNotConfirmed')}</p>
        ) : proofs.isError ? (
          <p className="al-quiet">{t('proofStateUnknown')}</p>
        ) : null
      )}

      {issued === null ? (
        <span className="al-proof-actions">
          <Button variant="secondary" loading={busy} onClick={() => { void issue(); }}>{issueLabel}</Button>
        </span>
      ) : (
        <div className="al-proof-code">
          <span className="al-proof-actions">
            <ButtonLink variant="primary" icon={<TelegramLogo size={16} />} href={issued.url} target="_blank" rel="noopener noreferrer">
              {`${t('proofOpen')} `}<span className="al-sr">{t('newTab')}</span>
            </ButtonLink>
            <Button variant="ghost" onClick={() => { setIssued(null); }}>{t('proofHide')}</Button>
          </span>
          <p className="al-quiet">{t('proofOpenHint')}</p>
          <p className="al-quiet">{t('proofCommandHint')}</p>
          <CodeBlock code={issued.command} label={t('proofCommandLabel')} copyLabel={t('proofCopy')} copiedLabel={t('proofCopied')} onCopyError={() => { setCopyFailed(true); }} />
          {copyFailed && <p className="al-quiet">{t('proofCopyFailed')}</p>}
          <p className="al-proof-meta">{t('proofValidUntil', { time: format.time(issued.deadline) })} {t('proofAttempts', { max: CHAT_PROOF_MAX_ATTEMPTS })}</p>
          <p className="al-quiet">{proofs.isError ? t('proofPollFailed') : t('proofWaiting')}</p>
        </div>
      )}
      {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
    </section>
  );
}
