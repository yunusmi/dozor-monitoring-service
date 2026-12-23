import { Banner } from '@dozor/ui/banner';
import { Button, ButtonLink } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Checkbox } from '@dozor/ui/checkbox';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { EmptyState } from '@dozor/ui/empty-state';
import { Input } from '@dozor/ui/input';
import { Tag } from '@dozor/ui/tag';
import { Toggle } from '@dozor/ui/toggle';
import { backoffMs, DIGEST_SECTIONS, NOTIFY_EVENTS, SPEC_OUTBOX_POLICY, validateDigestSettings } from '@dozor/core/notify';
import { BellSimpleSlash } from '@phosphor-icons/react/dist/ssr/BellSimpleSlash';
import { ChatText } from '@phosphor-icons/react/dist/ssr/ChatText';
import { DeviceMobile } from '@phosphor-icons/react/dist/ssr/DeviceMobile';
import { EnvelopeSimple } from '@phosphor-icons/react/dist/ssr/EnvelopeSimple';
import { PaperPlaneTilt } from '@phosphor-icons/react/dist/ssr/PaperPlaneTilt';
import { PencilSimple } from '@phosphor-icons/react/dist/ssr/PencilSimple';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Question } from '@phosphor-icons/react/dist/ssr/Question';
import { TelegramLogo } from '@phosphor-icons/react/dist/ssr/TelegramLogo';
import { Trash } from '@phosphor-icons/react/dist/ssr/Trash';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { WebhooksLogo } from '@phosphor-icons/react/dist/ssr/WebhooksLogo';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createLink } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ApiError, isAbort, queryKey, useLeaveGuard, useSession } from '../../app/public';
import { ChannelDialog, type ChannelDialogMode } from './ChannelDialog';
import { chatText, useChatProofs } from './ChatProofPanel';
import { channelDetail, knownType, statesById, unconfirmedChannels, usesSharedBot } from './chatProof';
import { clockTimeIsValid, timeZoneIsValid, type DigestRecord } from './contract';
import { messages } from './messages';
import { LeaveDialog, LoadFailure, Loading, PageHead, SaveBar, SaveFailure } from './parts';
import { isForbidden, readSaveProblem, useRights, type SaveProblem } from './problems';
import type { AlertingSource, ChannelView, ChatProofStateView, DeliveryCountsView, DeliveryStatsView, RouteEntry, TestAllOutcome } from './source';
import { useAlertingSource } from './useSource';

type T = ReturnType<typeof messages.useT>;
type DirtyReport = (id: string, dirty: boolean) => void;

const pairKey = (event: string, channelId: string): string => `${event}|${channelId}`;
/** One more try of a failed read, but not of an abort or a refusal (asking again would be refused again). */
const readRetry = (n: number, e: unknown): boolean => !isAbort(e) && !isForbidden(e) && n < 1;

function useScope() {
  const { company } = useSession();
  return useMemo(() => ({ orgId: company?.id ?? '', envId: null }), [company?.id]);
}

// ---- channels ----

const TYPE_ICONS = {
  telegram: TelegramLogo,
  email: EnvelopeSimple,
  webhook: WebhooksLogo,
  push: DeviceMobile,
  unknown: Question,
} as const;

/** A router link with the look of the kit's Button (the kit's ButtonLink, navigating through the router). */
const RouterButtonLink = createLink(ButtonLink);

/**
 * The fixed sentences of a failed channel test (API alerting/channel-test.ts TEST_ERRORS, channels-test-all.ts TEST_ALL_FAILED); they
 * live in the API, not in @dozor/contracts, so no test can compare this table with them. The answer carries no code, so the exact
 * sentence is the stable key; each has its own text in both locales. A sentence this table does not know (a newer server) gets one
 * generic text: the server's English is never shown inside the Russian screen. The refusal of a webhook address is not here: it names
 * the ports the server allows, see refusalText.
 */
const TEST_ERROR_CODES: ReadonlyMap<string, TestErrorCode> = new Map<string, TestErrorCode>([
  ['the webhook did not answer', 'unreachable'],
  ['the webhook answered with a status other than 2xx', 'status'],
  ['a test of this channel type is not available yet', 'unsupported'],
  ['the shared Dozor bot sends no test message: the chat of the channel is confirmed and its alerts go there', 'sharedBot'],
  ['the chat of the channel is not confirmed: post the confirmation code of the channel in the chat', 'chatUnconfirmed'],
  ['the test took too long', 'timedOut'],
  ['the secret of the channel cannot be used', 'secret'],
  ['Telegram refused the bot token of the channel: check the token in its secret', 'botRefused'],
  ['Telegram could not be reached to register the webhook of the bot', 'botUnreachable'],
  ['the chat of the channel is not a Telegram chat id or @username', 'chatMalformed'],
  ['Telegram refused the message: check the chat id and that the bot is in the chat', 'chatRefused'],
  ['Telegram asked to wait before the next message: try again later', 'telegramBusy'],
  ['Telegram could not be reached to send the test message', 'telegramUnreachable'],
  ['mail is not configured on this server', 'mailOff'],
  ['a test goes only to addresses that are the verified sign-in email of a member of the company: this channel has none', 'emailNoMember'],
  ['the test went only to the addresses that are the verified sign-in email of a member; the other addresses got none', 'emailSomeSkipped'],
  ['a test of this channel was sent a moment ago: wait a minute before the next one', 'cooldown'],
  ['the mail server did not accept the test', 'mailFailed'],
  ['other test letters are being sent right now: try again later', 'mailBusy'],
  // the test of every channel: a test that threw on the server (channels-test-all.ts TEST_ALL_FAILED)
  ['the test could not be run', 'notRun'],
  ['a push test goes to your own phones: sign in to the Dozor app on a phone first', 'pushNoDevice'],
]);

type TestErrorCode =
  | 'unreachable' | 'status' | 'unsupported' | 'sharedBot' | 'chatUnconfirmed' | 'timedOut' | 'secret' | 'botRefused'
  | 'botUnreachable' | 'chatMalformed' | 'chatRefused' | 'telegramBusy' | 'telegramUnreachable' | 'mailOff' | 'emailNoMember'
  | 'emailSomeSkipped' | 'cooldown' | 'mailFailed' | 'mailBusy' | 'notRun' | 'pushNoDevice';

/**
 * The refusal of a webhook address (API alerting/webhook-ports.ts webhookRefusal, T-450) is one frame around the ports the server
 * allows: nothing (any port, the default), "on port 443" (the sentence before T-450), "on ports 443, 8000-8100", or "on the allowed
 * ports" when the list is too long to name.
 */
const REFUSAL_HEAD = 'the address of the webhook is not allowed for a test (https ';
const REFUSAL_TAIL = 'to a public address only)';
/** The named ports: single ports and ranges, ", " between them; at most this long (the API names up to 120 characters). */
const NAMED_PORTS = /^on ports? (\d{1,5}(?:-\d{1,5})?(?:, \d{1,5}(?:-\d{1,5})?)*) $/;
const MAX_NAMED_PORTS = 200;

/** Every number of a port list is a port (1..65535) and every range goes up: otherwise the list is not shown. */
function portsAreSane(list: string): boolean {
  return list.split(', ').every((item) => {
    const [from, to] = item.split('-').map(Number);
    const last = to ?? from;
    return from !== undefined && last !== undefined && from >= 1 && last <= 65_535 && from <= last;
  });
}

/** The refusal of a webhook address in our words; null when `error` is not that refusal. */
function refusalText(t: T, error: string): string | null {
  if (error.length < REFUSAL_HEAD.length + REFUSAL_TAIL.length || !error.startsWith(REFUSAL_HEAD) || !error.endsWith(REFUSAL_TAIL)) return null;
  const where = error.slice(REFUSAL_HEAD.length, error.length - REFUSAL_TAIL.length);
  if (where === '') return t('testErr_refused');
  const ports = where.length <= MAX_NAMED_PORTS ? NAMED_PORTS.exec(where)?.[1] : undefined;
  // "on the allowed ports", or ports this version cannot read: still the refusal, without naming them
  return ports !== undefined && portsAreSane(ports) ? t('testErr_refusedPorts', { ports }) : t('testErr_refusedAllowedPorts');
}

/** Why a channel test failed, in our words; '' when the server named no reason. */
export function testErrorText(t: T, error: string | null): string {
  if (error === null || error.trim() === '') return '';
  const text = error.trim();
  const refusal = refusalText(t, text);
  if (refusal !== null) return refusal;
  const code = TEST_ERROR_CODES.get(text);
  return code === undefined ? t('testErrOther') : t(`testErr_${code}`);
}

/** The one-line notice of the channels card, with the reason of a failed test under it ('' when none). */
interface Notice {
  readonly text: string;
  readonly reason: string;
}
const NO_NOTICE: Notice = { text: '', reason: '' };

/** What the header test of every channel gave (T-345). */
type TestAllState = { readonly kind: 'done'; readonly outcome: TestAllOutcome } | { readonly kind: 'problem'; readonly problem: SaveProblem };

/** The three counters of the mockup in one line: "В очереди: 0 · Истекло за 24 ч: 2 · Ошибок: 0". */
function countersText(t: T, c: DeliveryCountsView, hours: number): string {
  return [t('cntQueued', { count: c.queued }), t('cntExpired', { hours, count: c.expired }), t('cntErrors', { count: c.errors })].join(' · ');
}

/** One line per tested channel: the name from the list (an id when the channel went meanwhile), the outcome, the reason in our words. */
function TestAllReport({ t, state, channels }: { t: T; state: TestAllState; channels: readonly ChannelView[] }) {
  if (state.kind === 'problem') {
    const p = state.problem;
    return <p className="al-err" role="alert">{p.kind === 'forbidden' ? t('testAllForbidden') : p.kind === 'unknown' ? t('testAllUnknown') : t('testAllRejected')}</p>;
  }
  const { results, notTested } = state.outcome;
  const byId = new Map(channels.map((c) => [c.id.toLowerCase(), c]));
  return (
    <div className="al-test-all" role="status">
      <p>{results.length === 0 ? t('testAllNone') : t('testAllDone', { ok: results.filter((r) => r.ok).length, total: results.length })}</p>
      {results.length > 0 && (
        <ul className="al-test-all-list" aria-label={t('testAllResults')}>
          {results.map((r) => {
            const c = byId.get(r.channelId.toLowerCase());
            const name = c?.name ?? r.channelId;
            const shared = c !== undefined && usesSharedBot(c);
            const line = r.ok ? t('testAllOkItem', { name }) : shared ? t('testAllSharedItem', { name }) : t('testAllFailedItem', { name });
            const why = r.ok || shared ? '' : testErrorText(t, r.error);
            return (
              <li key={r.channelId}>
                {line}
                {why !== '' && <span className="al-row-hint al-reason">{why}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {notTested > 0 && <p className="al-quiet">{t('testAllNotTested', { count: notTested })}</p>}
    </div>
  );
}

interface ChannelsCardProps {
  source: AlertingSource;
  canEdit: boolean;
  channels: readonly ChannelView[];
  /** The delivery counters; null while they load or when they cannot be read (the rows then show none). */
  stats: DeliveryStatsView | null;
  testAll: TestAllState | null;
  /** Whether the chats of the channels on the shared bot are confirmed (T-433); null while unknown (not read, or failed). */
  chats: ReadonlyMap<string, ChatProofStateView> | null;
  /** The chat states could not be read: the card says so once, and marks no row. */
  chatsFailed: boolean;
  notice: Notice;
  /** A new notice; it always replaces the reason line too, so a reason never outlives the notice it belongs to. */
  setNotice: (text: string, reason?: string) => void;
  onAdd: () => void;
  onEdit: (c: ChannelView) => void;
  /** Open the channel and issue the code of its chat at once. */
  onConfirmChat: (c: ChannelView) => void;
  onDelete: ((c: ChannelView) => void) | null;
}

function ChannelsCard({ source, canEdit, channels, stats, testAll, chats, chatsFailed, notice, setNotice, onAdd, onEdit, onConfirmChat, onDelete }: ChannelsCardProps) {
  const t = messages.useT();
  const chatOf = (c: ChannelView): ChatProofStateView | undefined => (usesSharedBot(c) ? chats?.get(c.id.toLowerCase()) : undefined);
  const test = useMutation({
    mutationFn: (c: ChannelView) => source.testChannel(c.id).then((r) => ({ r, c })),
    onSuccess: ({ r, c }) => {
      if (r.ok) setNotice(t('testOk', { name: c.name }));
      // the shared-bot case is said in our words, without a reason line
      else if (usesSharedBot(c)) setNotice(chatOf(c)?.confirmed === true ? t('testSharedBotConfirmed', { name: c.name }) : t('testSharedBot', { name: c.name }));
      else setNotice(t('testFailed', { name: c.name }), testErrorText(t, r.error));
    },
    onError: (e, c) => {
      const p = readSaveProblem(e);
      setNotice(p.kind === 'forbidden' ? t('testForbidden', { name: c.name }) : p.kind === 'other' ? t('testRejected', { name: c.name }) : t('testUnknown', { name: c.name }));
    },
  });
  return (
    <Card kicker={t('kChannels')} className="al-card">
      {channels.length === 0 ? (
        // X7: nowhere to send alerts, and the one next step (adding a channel) for who may take it
        <EmptyState
          icon={<BellSimpleSlash size={30} />}
          titleLevel={2}
          title={t('noChannelsTitle')}
          description={t('noChannelsText')}
          {...(canEdit ? { action: <Button variant="secondary" onClick={onAdd}>{t('noChannelsCta')}</Button> } : {})}
        />
      ) : (
        <ul className="al-list" aria-label={t('kChannels')}>
          {channels.map((c) => {
            const Icon = TYPE_ICONS[knownType(c.type)];
            const shared = usesSharedBot(c);
            const chat = chatOf(c);
            const unconfirmed = chat?.confirmed === false;
            const counts = stats?.byChannel.get(c.id.toLowerCase());
            return (
              <li key={c.id} className="al-list-row al-channel">
                <Icon size={20} className="al-channel-icon" aria-hidden="true" />
                <span className="al-row-text">
                  <span className="al-row-name">{c.name}</span>
                  <span className="al-row-hint al-mono al-ellipsis">{channelDetail(t, c)}</span>
                  {stats !== null && counts !== undefined && (
                    <span className="al-row-hint al-counters">
                      <span className="al-sr">{t('cntLabel', { hours: stats.windowHours })}: </span>
                      {countersText(t, counts, stats.windowHours)}
                    </span>
                  )}
                  {chat?.confirmed === true && <span className="al-row-hint">{t('chatConfirmedRow', { chat: chatText(t, chat.chatTitle, chat.chatType) })}</span>}
                  {unconfirmed && <span className="al-row-hint">{t('chatUnconfirmedRow')}</span>}
                  {canEdit && shared && <span className="al-row-hint">{t('testSharedBotHint')}</span>}
                </span>
                {unconfirmed && <Tag variant="accent">{t('chatUnconfirmed')}</Tag>}
                <Tag variant="neutral">{c.enabled ? t('chOn') : t('chOff')}</Tag>
                {canEdit && (
                  <span className="al-actions">
                    {unconfirmed && <Button variant="secondary" aria-label={t('confirmChatLabel', { name: c.name })} onClick={() => { onConfirmChat(c); }}>{t('confirmChat')}</Button>}
                    <Button variant="ghost" icon={<PaperPlaneTilt size={16} />} disabled={!c.enabled} loading={test.isPending && test.variables?.id === c.id} aria-label={t('testLabel', { name: c.name })} onClick={() => { setNotice(''); test.mutate(c); }}>{t('test')}</Button>
                    {c.config.type !== 'unknown' && <Button variant="ghost" icon={<PencilSimple size={16} />} aria-label={t('editLabel', { name: c.name })} onClick={() => { onEdit(c); }}>{t('edit')}</Button>}
                    {onDelete !== null && <Button variant="ghost" icon={<Trash size={16} />} aria-label={t('delLabel', { name: c.name })} onClick={() => { onDelete(c); }}>{t('del')}</Button>}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {chatsFailed && channels.some(usesSharedBot) && <p className="al-quiet">{t('chatsUnknown')}</p>}
      <div role="status" className="al-notice">{notice.text}{notice.reason === '' ? null : <span className="al-row-hint al-reason">{notice.reason}</span>}</div>
      {testAll !== null && <TestAllReport t={t} state={testAll} channels={channels} />}
    </Card>
  );
}

// ---- delete (only when the source can: DELETE /channels/{id} of T-345, see source.ts 6a) ----

function DeleteDialog({ channel, remove, onClose, onDone }: { channel: ChannelView; remove: (id: string) => Promise<void>; onClose: () => void; onDone: (text: string) => void }) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useScope();
  const cancel = useRef<HTMLButtonElement>(null);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  /** The server's sentence of a 409: the escalation policies that still send to the channel (data, shown as such). */
  const [inUse, setInUse] = useState<string | null>(null);
  const del = useMutation({
    mutationFn: () => remove(channel.id),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKey(scope, 'channels') }),
        client.invalidateQueries({ queryKey: queryKey(scope, 'routes') }),
        client.invalidateQueries({ queryKey: queryKey(scope, 'channel-delivery-stats') }),
      ]);
      onDone(t('deleted', { name: channel.name }));
    },
    onError: async (error) => {
      const next = readSaveProblem(error);
      // a channel already gone is what the user wanted; the list is read again either way
      if (error instanceof ApiError && error.code === 'not_found') {
        await client.invalidateQueries({ queryKey: queryKey(scope, 'channels') });
        onDone(t('channelGone'));
        return;
      }
      setProblem(next);
      setInUse(error instanceof ApiError && error.code === 'conflict' ? error.message.slice(0, 300) : null);
      if (next.kind === 'unknown') await client.invalidateQueries({ queryKey: queryKey(scope, 'channels') });
    },
  });
  return (
    <Dialog
      open
      role="alertdialog"
      title={t('delTitle', { name: channel.name })}
      initialFocus={cancel}
      onClose={onClose}
      actions={
        <>
          <Button ref={cancel} variant="secondary" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" icon={<Trash size={16} />} loading={del.isPending} onClick={() => { setProblem(null); setInUse(null); del.mutate(); }}>{t('del')}</Button>
        </>
      }
    >
      <DialogText>{t('delText')}</DialogText>
      {problem !== null && (
        <p className="al-err" role="alert">
          {problem.kind === 'forbidden'
            ? t('forbiddenText')
            : problem.kind === 'unknown'
              ? t('delUnknown', { name: channel.name })
              : inUse !== null
                ? t('delInUse', { name: channel.name })
                : t('delFailed', { name: channel.name })}
          {problem.kind === 'other' && inUse !== null && inUse !== '' && <span className="al-row-hint al-reason">{t('testReason', { reason: inUse })}</span>}
        </p>
      )}
    </Dialog>
  );
}

// ---- routes ----

interface RoutesCardProps {
  source: AlertingSource;
  rights: boolean;
  channels: readonly ChannelView[];
  /** Enabled channels on the shared bot whose chat is known to be unconfirmed (T-433): the shared bot sends them nothing. */
  unconfirmed: readonly ChannelView[];
  report: DirtyReport;
}

function RoutesCard({ source, rights, channels, unconfirmed, report }: RoutesCardProps) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useScope();
  const key = queryKey(scope, 'routes');
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => source.getRoutes(signal), retry: readRetry });
  const [edit, setEdit] = useState<ReadonlySet<string> | null>(null);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [notice, setNotice] = useState('');
  const known = useMemo(() => new Set(channels.map((c) => c.id)), [channels]);
  const baseline = useMemo(() => new Set((query.data ?? []).map((r) => pairKey(r.event, r.channelId))), [query.data]);
  const current = edit ?? baseline;
  const dirty = edit !== null && (edit.size !== baseline.size || [...edit].some((k) => !baseline.has(k)));
  const reported = useCallback((d: boolean) => { report('routes', d); }, [report]);
  useReportDirty(dirty, reported);

  const save = useMutation({
    mutationFn: (): Promise<readonly RouteEntry[]> => {
      // rows this screen cannot show (a channel it does not list, an event of a newer server) are not ours to drop
      const kept = (query.data ?? []).filter((r) => !known.has(r.channelId) || !(NOTIFY_EVENTS as readonly string[]).includes(r.event));
      const mine: RouteEntry[] = [];
      for (const event of NOTIFY_EVENTS) for (const c of channels) if (current.has(pairKey(event, c.id))) mine.push({ event, channelId: c.id });
      return source.putRoutes([...mine, ...kept]);
    },
    onSuccess: (next) => { client.setQueryData(key, next); setEdit(null); setProblem(null); setNotice(t('saved')); },
    onError: async (error) => {
      const next = readSaveProblem(error);
      setProblem(next);
      if (next.kind === 'unknown') await client.invalidateQueries({ queryKey: key });
    },
  });

  if (query.isPending) return <Card kicker={t('kRouting')} className="al-card"><Loading /></Card>;
  if (query.isError) return <Card kicker={t('kRouting')} className="al-card"><LoadFailure error={query.error} onRetry={() => { void query.refetch(); }} /></Card>;

  const toggle = (event: string, channelId: string, on: boolean): void => {
    const next = new Set(current);
    if (on) next.add(pairKey(event, channelId)); else next.delete(pairKey(event, channelId));
    setEdit(next);
    setProblem(null);
    setNotice('');
  };
  const enabled = channels.filter((c) => c.enabled);
  // the quiet exception that matters: a critical alert that goes nowhere
  const criticalLost = channels.length > 0 && !enabled.some((c) => current.has(pairKey('critical', c.id)));
  // Critical routed (as the matrix shows it now, edits included) to a chat the shared bot does not write to
  const criticalUnconfirmed = unconfirmed.filter((c) => current.has(pairKey('critical', c.id)));
  const disabled = !rights || save.isPending;

  return (
    <Card kicker={t('kRouting')} className="al-card">
      {channels.length === 0 ? (
        <p className="al-quiet">{t('noChannelsText')}</p>
      ) : (
        <div className="al-scroll">
          <table className="al-matrix">
            <caption className="al-sr">{t('routingCaption')}</caption>
            <thead>
              <tr>
                <th scope="col"><span className="al-sr">{t('colEvent')}</span></th>
                {channels.map((c) => <th scope="col" key={c.id}>{c.name}{!c.enabled && <span className="al-quiet"> ({t('chOff')})</span>}</th>)}
              </tr>
            </thead>
            <tbody>
              {NOTIFY_EVENTS.map((event) => (
                <tr key={event}>
                  <th scope="row">{t(`ev_${event}`)}</th>
                  {channels.map((c) => (
                    <td key={c.id}>
                      <Checkbox
                        label={<span className="al-sr">{t('routeLabel', { event: t(`ev_${event}`), channel: c.name })}</span>}
                        checked={current.has(pairKey(event, c.id))}
                        disabled={disabled}
                        onChange={(e) => { toggle(event, c.id, e.target.checked); }}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {criticalLost && (
        <Banner tone="problem" title={t('criticalLostTitle')}>{t('criticalLostText')}</Banner>
      )}
      {criticalUnconfirmed.length > 0 && (
        <Banner tone="problem" title={criticalUnconfirmed.length === 1 ? t('criticalUnconfirmedOne') : t('criticalUnconfirmedMany')}>
          {t('criticalUnconfirmedText', { names: criticalUnconfirmed.map((c) => t('quotedName', { name: c.name })).join(', ') })}
        </Banner>
      )}
      <p className="al-quiet">{t('onCallNote')}</p>
      {problem !== null && <SaveFailure problem={problem} />}
      <div role="status" className="al-notice">{notice}</div>
      {rights && channels.length > 0 && (
        <SaveBar dirty={dirty} blockedReason={null} saving={save.isPending} reasonId={`${scope.orgId}-routes`} onDiscard={() => { setEdit(null); setProblem(null); }} onSave={() => { save.mutate(); }} />
      )}
    </Card>
  );
}

/** Report a changed dirty flag upward (an effect, because the parent holds the flags of several cards). */
function useReportDirty(dirty: boolean, report: (d: boolean) => void): void {
  useEffect(() => { report(dirty); return () => { report(false); }; }, [dirty, report]);
}

// ---- delivery (the policy is read-only, from core; the counters from GET /channels/delivery-stats, T-345) ----

function DeliveryCard({ stats, failed }: { stats: DeliveryStatsView | null; failed: boolean }) {
  const t = messages.useT();
  const steps = Array.from({ length: SPEC_OUTBOX_POLICY.maxAttempts - 1 }, (_, i) => backoffMs(i + 1, SPEC_OUTBOX_POLICY.baseDelayMs) / 1000);
  return (
    <Card kicker={t('kDelivery')} className="al-card">
      <div className="al-tags" aria-label={t('backoffLabel')}>{steps.map((s) => <Tag key={s} variant="outline">{t('seconds', { count: s })}</Tag>)}</div>
      <dl className="al-facts">
        <div><dt>{t('maxAttempts')}</dt><dd>{SPEC_OUTBOX_POLICY.maxAttempts}</dd></div>
        <div><dt>{t('expiry')}</dt><dd>{t('minutes', { count: SPEC_OUTBOX_POLICY.expiryMs / 60_000 })}</dd></div>
      </dl>
      <p className="al-quiet">{t('deliveryNote')}</p>
      {stats !== null && (
        <div className="al-counters-total">
          <p>{countersText(t, stats.totals, stats.windowHours)}</p>
          <p className="al-quiet">{t('cntTotals')}</p>
          {stats.truncated && <p className="al-quiet">{t('cntTruncated')}</p>}
        </div>
      )}
      {stats === null && failed && <p className="al-quiet">{t('cntUnavailable')}</p>}
    </Card>
  );
}

// ---- digest ----

interface DigestDraft {
  enabled: boolean;
  time: string;
  timezone: string;
  sections: readonly string[];
}

const toDraft = (d: DigestRecord): DigestDraft => ({ enabled: d.enabled, time: d.time, timezone: d.timezone, sections: d.sections });
const sameDigest = (a: DigestDraft, b: DigestDraft): boolean =>
  a.enabled === b.enabled && a.time.trim() === b.time.trim() && a.timezone.trim() === b.timezone.trim() && a.sections.length === b.sections.length && a.sections.every((s) => b.sections.includes(s));

export function digestProblems(d: DigestDraft): { time: boolean; timezone: boolean } {
  const core = validateDigestSettings(d.time.trim(), d.timezone.trim());
  return {
    time: core.includes('digest.invalid_time') || !clockTimeIsValid(d.time.trim()),
    timezone: core.includes('digest.invalid_time_zone') || !timeZoneIsValid(d.timezone.trim()),
  };
}

function DigestCard({ source, rights, report }: { source: AlertingSource; rights: boolean; report: DirtyReport }) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useScope();
  const key = queryKey(scope, 'digest');
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => source.getDigest(signal), retry: readRetry });
  const [edit, setEdit] = useState<DigestDraft | null>(null);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [notice, setNotice] = useState('');
  const baseline = useMemo(() => (query.data === undefined ? null : toDraft(query.data)), [query.data]);
  const draft = edit ?? baseline;
  const dirty = edit !== null && baseline !== null && !sameDigest(edit, baseline);
  const reported = useCallback((d: boolean) => { report('digest', d); }, [report]);
  useReportDirty(dirty, reported);
  const timeId = useId();
  const zoneId = useId();

  const save = useMutation({
    mutationFn: (d: DigestDraft) => source.putDigest({ enabled: d.enabled, time: d.time.trim(), timezone: d.timezone.trim(), sections: d.sections }),
    onSuccess: (next) => { client.setQueryData(key, next); setEdit(null); setProblem(null); setNotice(t('saved')); },
    onError: async (error) => {
      const next = readSaveProblem(error);
      setProblem(next);
      if (next.kind === 'unknown') await client.invalidateQueries({ queryKey: key });
    },
  });

  if (query.isPending) return <Card kicker={t('kDigest')} className="al-card"><Loading /></Card>;
  if (query.isError || draft === null || baseline === null) return <Card kicker={t('kDigest')} className="al-card"><LoadFailure error={query.error} onRetry={() => { void query.refetch(); }} /></Card>;

  const bad = digestProblems(draft);
  const set = (patch: Partial<DigestDraft>): void => { setEdit({ ...draft, ...patch }); setProblem(null); setNotice(''); };
  const disabled = !rights || save.isPending;
  const unknown = draft.sections.filter((s) => !(DIGEST_SECTIONS as readonly string[]).includes(s));
  const reason = bad.time || bad.timezone ? t('blockedDigest') : null;

  return (
    <Card kicker={t('kDigest')} className="al-card">
      <Toggle checked={draft.enabled} disabled={disabled} label={t('digestEnabled')} onChange={(v) => { set({ enabled: v }); }} />
      <div className="al-two al-fields">
        <div className="al-field">
          <label htmlFor={timeId}>{t('digestTime')}</label>
          <Input id={timeId} value={draft.time} disabled={disabled} invalid={bad.time} inputMode="numeric" autoComplete="off" aria-describedby={bad.time ? `${timeId}-e` : undefined} onChange={(e) => { set({ time: e.target.value }); }} />
          {bad.time && <span id={`${timeId}-e`} className="al-err"><WarningCircle size={14} aria-hidden="true" />{t('errTime')}</span>}
        </div>
        <div className="al-field">
          <label htmlFor={zoneId}>{t('digestZone')}</label>
          <Input id={zoneId} value={draft.timezone} disabled={disabled} invalid={bad.timezone} autoComplete="off" spellCheck={false} aria-describedby={bad.timezone ? `${zoneId}-e` : undefined} onChange={(e) => { set({ timezone: e.target.value }); }} />
          {bad.timezone && <span id={`${zoneId}-e`} className="al-err"><WarningCircle size={14} aria-hidden="true" />{t('errZone')}</span>}
        </div>
      </div>
      <fieldset className="al-group" disabled={disabled}>
        <legend>{t('digestSections')}</legend>
        {DIGEST_SECTIONS.map((s) => (
          <Checkbox key={s} label={t(`sec_${s}`)} checked={draft.sections.includes(s)} onChange={(e) => { set({ sections: e.target.checked ? [...draft.sections, s] : draft.sections.filter((x) => x !== s) }); }} />
        ))}
      </fieldset>
      {unknown.length > 0 && <p className="al-quiet">{t('unknownSections', { count: unknown.length })}</p>}
      {problem !== null && <SaveFailure problem={problem} />}
      <div role="status" className="al-notice">{notice}</div>
      {rights && <SaveBar dirty={dirty} blockedReason={reason} saving={save.isPending} reasonId={`${zoneId}-reason`} onDiscard={() => { setEdit(null); setProblem(null); }} onSave={() => { save.mutate(draft); }} />}
    </Card>
  );
}

// ---- page ----

export function NotificationsView({ source }: { source: AlertingSource }) {
  const t: T = messages.useT();
  const rights = useRights('admin');
  const scope = useScope();
  const [dirtyMap, setDirtyMap] = useState<Readonly<Record<string, boolean>>>({});
  const report = useCallback<DirtyReport>((id, d) => { setDirtyMap((m) => (m[id] === d ? m : { ...m, [id]: d })); }, []);
  const dirty = Object.values(dirtyMap).some(Boolean);
  const blocker = useLeaveGuard(dirty);
  const channels = useQuery({ queryKey: queryKey(scope, 'channels'), queryFn: ({ signal }) => source.listChannels(signal), retry: readRetry });
  const stats = useQuery({ queryKey: queryKey(scope, 'channel-delivery-stats'), queryFn: ({ signal }) => source.getDeliveryStats(signal), retry: readRetry });
  const list = useMemo(() => channels.data ?? [], [channels.data]);
  // T-433: read only when a channel goes through the shared bot (only such channels are listed)
  const proofs = useChatProofs(source, { poll: false, enabled: list.some(usesSharedBot) });
  const chats = useMemo(() => (proofs.data === undefined ? null : statesById(proofs.data.items)), [proofs.data]);
  const unconfirmed = useMemo(() => unconfirmedChannels(list, chats), [list, chats]);
  const [dialog, setDialog] = useState<ChannelDialogMode | null>(null);
  const [deleting, setDeleting] = useState<ChannelView | null>(null);
  // the reason line lives with its notice: any later notice (an add, an edit, a delete, another test) replaces both
  const [notice, setNoticeState] = useState<Notice>(NO_NOTICE);
  const setNotice = (text: string, reason = ''): void => { setNoticeState(text === '' && reason === '' ? NO_NOTICE : { text, reason }); };
  const [testAll, setTestAll] = useState<TestAllState | null>(null);
  const remove = source.deleteChannel;
  const canEdit = rights.canEdit;
  const add = (): void => { setNotice(''); setTestAll(null); setDialog({ kind: 'create' }); };
  const testEvery = useMutation({
    mutationFn: () => source.testAllChannels(),
    onSuccess: (outcome) => { setTestAll({ kind: 'done', outcome }); },
    onError: (error) => { setTestAll({ kind: 'problem', problem: readSaveProblem(error) }); },
  });
  return (
    <div className="al-page">
      <PageHead title={t('notifTitle')} lead={t('notifLead')}>
        <span className="al-head-actions">
          {/* N5 has no entry of the settings menu (README: G1-G4 only): the templates of these messages are reached from here */}
          <RouterButtonLink to="/settings/templates" variant="ghost" icon={<ChatText size={16} aria-hidden="true" />}>{t('tplNav')}</RouterButtonLink>
          {canEdit && channels.isSuccess && list.length > 0 && (
            <>
              {list.some((c) => c.enabled) && (
                <Button variant="ghost" icon={<PaperPlaneTilt size={16} />} aria-label={t('testAllLabel')} loading={testEvery.isPending} onClick={() => { setNotice(''); setTestAll(null); testEvery.mutate(); }}>{t('test')}</Button>
              )}
              <Button variant="primary" icon={<Plus size={16} />} aria-label={t('addChannelLabel')} onClick={add}>{t('addChannel')}</Button>
            </>
          )}
        </span>
      </PageHead>
      {!canEdit && <p className="al-quiet">{t('readOnlyNote')}</p>}
      {channels.isPending ? <Loading /> : channels.isError ? <LoadFailure error={channels.error} onRetry={() => { void channels.refetch(); }} /> : (
        <>
          <ChannelsCard
            source={source}
            canEdit={canEdit}
            channels={list}
            stats={stats.data ?? null}
            testAll={testAll}
            chats={chats}
            chatsFailed={proofs.isError}
            notice={notice}
            setNotice={(text, reason) => { setTestAll(null); setNotice(text, reason); }}
            onAdd={add}
            onEdit={(c) => { setNotice(''); setTestAll(null); setDialog({ kind: 'edit', channel: c }); }}
            onConfirmChat={(c) => { setNotice(''); setTestAll(null); setDialog({ kind: 'edit', channel: c, confirmChat: true }); }}
            onDelete={remove === undefined ? null : (c) => { setNotice(''); setTestAll(null); setDeleting(c); }}
          />
          <RoutesCard source={source} rights={canEdit} channels={list} unconfirmed={unconfirmed} report={report} />
        </>
      )}
      <div className="al-two">
        <DeliveryCard stats={stats.data ?? null} failed={stats.isError} />
        <DigestCard source={source} rights={canEdit} report={report} />
      </div>
      {canEdit && dialog !== null && (
        <ChannelDialog
          // a new dialog for every channel (and for the switch from "new" to the created channel): its form starts from that channel
          key={dialog.kind === 'create' ? 'create' : dialog.channel.id}
          source={source}
          mode={dialog}
          onClose={() => { setDialog(null); }}
          onSaved={(c, created) => {
            setNotice(created ? t('created', { name: c.name }) : t('updated', { name: c.name }));
            // T-433: a new channel on the shared bot sends nothing until its chat is confirmed, so the dialog goes on with the code
            setDialog(created && usesSharedBot(c) ? { kind: 'edit', channel: c, confirmChat: true, created: true } : null);
          }}
        />
      )}
      {canEdit && deleting !== null && remove !== undefined && (
        <DeleteDialog channel={deleting} remove={remove} onClose={() => { setDeleting(null); }} onDone={(text) => { setDeleting(null); setNotice(text); }} />
      )}
      <LeaveDialog blocker={blocker} />
    </div>
  );
}

export default function NotificationsPage() {
  const source = useAlertingSource();
  return source === null ? null : <NotificationsView source={source} />;
}
