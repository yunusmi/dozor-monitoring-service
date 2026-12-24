import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Textarea } from '@dozor/ui/textarea';
import { Toggle } from '@dozor/ui/toggle';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ApiError, queryKey, useActionKey, useCompanyScope } from '../../app/public';
import { ChatProofPanel } from './ChatProofPanel';
import { usesSharedBot } from './chatProof';
import {
  ADDRESSES_MAX,
  CHANNEL_TYPES,
  CHAT_ID_MAX,
  configChanged,
  createBody,
  draftOf,
  draftProblems,
  emptyDraft,
  fieldOfServerPath,
  hasProblems,
  NAME_MAX,
  patchBody,
  SECRET_NAME_MAX,
  URL_MAX,
  type ChannelDraft,
  type ChannelType,
  type DraftField,
  type FieldProblem,
} from './channels';
import { MAX_EMAIL_ADDRESSES } from './contract';
import { messages } from './messages';
import { readSaveProblem } from './problems';
import type { AlertingSource, ChannelView } from './source';

type T = ReturnType<typeof messages.useT>;

export type ChannelDialogMode =
  | { readonly kind: 'create' }
  | {
      readonly kind: 'edit';
      readonly channel: ChannelView;
      /** A telegram channel on the shared bot: issue the code of its chat at once (T-433). */
      readonly confirmChat?: boolean;
      /** The channel was just created by this dialog (said in the dialog). */
      readonly created?: boolean;
    };

/** The channel read again after its chat was confirmed (T-433): the form must not keep the chat id typed before. */
type Reload = 'idle' | 'loading' | 'failed';

/** What the dialog says after a refused or unknown save. */
type Failure =
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'limit' }
  | { readonly kind: 'gone' }
  | { readonly kind: 'contract' }
  | { readonly kind: 'other' };

function problemText(t: T, p: FieldProblem | undefined): string | undefined {
  if (p === undefined) return undefined;
  switch (p.kind) {
    case 'required': return t('errRequired');
    case 'tooLong': return t('eTooLong', { max: p.max });
    case 'invalid': return t('eInvalid');
    case 'topic': return t('eTopic');
    case 'secretName': return t('eSecretName');
    case 'url': return t('eUrl');
    case 'urlAgain': return t('eUrlAgain');
    case 'tooMany': return t('eTooMany', { max: p.max });
    case 'badAddress': return t('eBadAddress', { address: p.address });
    case 'duplicate': return t('eDuplicate', { address: p.address });
  }
}

function failureOf(error: unknown, editing: boolean): Failure {
  if (error instanceof ApiError) {
    if (error.code === 'limit_reached') return { kind: 'limit' };
    if (editing && error.code === 'not_found') return { kind: 'gone' };
  }
  const p = readSaveProblem(error);
  return p.kind === 'forbidden' ? { kind: 'forbidden' } : p.kind === 'unknown' ? { kind: 'unknown' } : { kind: 'other' };
}

function FailureBanner({ failure }: { failure: Failure }) {
  const t = messages.useT();
  const title = failure.kind === 'unknown' ? t('maybeSavedTitle') : t('saveFailedTitle');
  const text = {
    forbidden: t('forbiddenText'),
    unknown: t('maybeSavedText'),
    limit: t('limitReached'),
    gone: t('channelGone'),
    contract: t('blockedContract'),
    other: t('saveFailedText'),
  }[failure.kind];
  return <Banner tone="notice" icon={<Warning size={20} />} title={title} announce="assertive">{text}</Banner>;
}

export interface ChannelDialogProps {
  source: AlertingSource;
  mode: ChannelDialogMode;
  onClose: () => void;
  /** After a save the server confirmed: the channel as it answered, and whether it was new. */
  onSaved: (channel: ChannelView, created: boolean) => void;
}

/**
 * Add or edit a channel (G3). Field errors show once a field was changed or a save was tried; the contract is the last gate before the
 * request. A create keeps its Idempotency-Key across retries of an unknown outcome (useActionKey). Secrets are names; the stored
 * webhook URL is never read back into the form.
 */
export function ChannelDialog({ source, mode, onClose, onSaved }: ChannelDialogProps) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useCompanyScope();
  // the channel as last read: after a confirmation of its chat it is read again (the server moved its chat id and may drop its topic)
  const [editing, setEditing] = useState<ChannelView | undefined>(mode.kind === 'edit' ? mode.channel : undefined);
  const [draft, setDraft] = useState<ChannelDraft>(() => (editing === undefined ? emptyDraft('telegram') : draftOf(editing) ?? emptyDraft('telegram')));
  const [reload, setReload] = useState<Reload>('idle');
  const [reloaded, setReloaded] = useState(false);
  const reloadRun = useRef<AbortController | null>(null);
  const [touched, setTouched] = useState<ReadonlySet<DraftField>>(new Set());
  const [tried, setTried] = useState(false);
  const [serverField, setServerField] = useState<DraftField | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const action = useActionKey();
  const formId = useId();
  const listId = useId();
  const nameRef = useRef<HTMLInputElement>(null);

  const needsSecrets = draft.type === 'telegram' || draft.type === 'webhook';
  // Only a suggestion list: when it cannot be read (no right, no answer) the fields still take any valid name.
  const secrets = useQuery({
    queryKey: queryKey(scope, 'alerting-secret-options'),
    queryFn: ({ signal }) => source.listSecretOptions(signal),
    enabled: needsSecrets,
    retry: false,
  });

  const problems = draftProblems(draft, editing);
  const shown = (field: DraftField): string | undefined => {
    if (serverField === field) return t('eServerField');
    const p = problems[field];
    // "enter the URL again" is caused by ANOTHER field (the signature): it shows at once, not when the URL field is touched
    return tried || touched.has(field) || p?.kind === 'urlAgain' ? problemText(t, p) : undefined;
  };
  const patch = editing === undefined ? null : patchBody(draft, editing);
  const unchanged = patch?.kind === 'unchanged';

  const save = useMutation({
    mutationFn: async (d: ChannelDraft): Promise<{ channel: ChannelView; created: boolean }> => {
      if (editing === undefined) {
        const body = createBody(d);
        if (body === null) throw new ContractGate();
        return { channel: await source.createChannel(body, action.key()), created: true };
      }
      const p = patchBody(d, editing);
      if (p.kind !== 'body') throw new ContractGate();
      return { channel: await source.updateChannel(editing.id, p.body), created: false };
    },
    onSuccess: async ({ channel, created }) => {
      action.settle();
      // a new chat id or bot changes whether the chat is confirmed (T-433)
      await Promise.all([
        client.invalidateQueries({ queryKey: queryKey(scope, 'channels') }),
        client.invalidateQueries({ queryKey: queryKey(scope, 'telegram-chat-proofs') }),
      ]);
      onSaved(channel, created);
    },
    onError: (error) => {
      if (error instanceof ContractGate) {
        setFailure({ kind: 'contract' });
        return;
      }
      action.settle(error);
      const next = failureOf(error, editing !== undefined);
      setFailure(next);
      // only a validation answer names a field; any other failure leaves no mark of an earlier one
      setServerField(error instanceof ApiError && error.code === 'validation_failed' ? fieldOfServerPath(error.field) : null);
      // the list is read again (the change may be saved, or the channel is gone); the draft is the dialog's own state, a late read does
      // not touch it. Not awaited (T-462): an awaited onError keeps the mutation pending, so the save would stay busy and refuse a retry.
      if (next.kind === 'unknown' || next.kind === 'gone') void client.invalidateQueries({ queryKey: queryKey(scope, 'channels') });
    },
  });

  const orgId = scope.orgId;
  const channelsKey = useMemo(() => queryKey({ orgId, envId: null }, 'channels'), [orgId]);
  /**
   * After a confirmation (T-372 security review): the chat id of the channel is now the confirmed chat's, and a chat change dropped its
   * topic. A save of the form as it was would write the typed chat id back and drop the confirmation, so the channel is read again and
   * its telegram fields replace the draft's (name and the switch keep what was typed). Saving waits until the read succeeded.
   */
  const readAgain = useCallback(async (): Promise<void> => {
    if (editing === undefined) return;
    reloadRun.current?.abort();
    const mine = new AbortController();
    reloadRun.current = mine;
    setReload('loading');
    setReloaded(false);
    try {
      // a read already in flight may have started before the confirmation: it is cancelled, the one used here starts now
      await client.cancelQueries({ queryKey: channelsKey });
      const list = await client.fetchQuery({ queryKey: channelsKey, queryFn: ({ signal }) => source.listChannels(signal), staleTime: 0, retry: false });
      if (mine.signal.aborted) return;
      const fresh = list.find((c) => c.id === editing.id);
      if (fresh === undefined) {
        setReload('idle');
        setFailure({ kind: 'gone' });
        return;
      }
      const next = draftOf(fresh);
      setEditing(fresh);
      if (next !== null) setDraft((d) => ({ ...next, name: d.name, enabled: d.enabled }));
      setTouched((s) => { const out = new Set(s); for (const f of ['chatId', 'topicId', 'botToken'] as const) out.delete(f); return out; });
      setServerField(null);
      setReload('idle');
      setReloaded(true);
    } catch {
      // whatever failed, the form still holds the old chat id: it stays blocked until a read succeeds
      if (!mine.signal.aborted) setReload('failed');
    }
  }, [client, channelsKey, editing, source]);
  useEffect(() => () => { reloadRun.current?.abort(); }, []);
  const staleChannel = useCallback(() => { void client.invalidateQueries({ queryKey: channelsKey }); }, [client, channelsKey]);
  const confirmed = useCallback(() => { void readAgain(); }, [readAgain]);

  const change = (patch_: Partial<ChannelDraft>, field?: DraftField): void => {
    setDraft((d) => ({ ...d, ...patch_ }));
    if (field !== undefined) {
      setTouched((s) => (s.has(field) ? s : new Set(s).add(field)));
      if (serverField === field) setServerField(null);
    }
    setFailure(null);
  };

  const blocked = hasProblems(problems);
  const waitingForRead = reload !== 'idle';
  const submit = (): void => {
    setTried(true);
    if (blocked || unchanged || waitingForRead || save.isPending) return;
    // the server's mark belongs to the answer it came with: a new request starts without it
    setServerField(null);
    save.mutate(draft);
  };

  const title = editing === undefined ? t('dlgAddTitle') : t('dlgEditTitle', { name: editing.name });
  const reasonId = `${formId}-reason`;
  const reason = waitingForRead ? t('proofReloadBlocks') : tried && blocked ? t('blockedChannel') : unchanged ? t('nothingChanged') : '';
  // the stored channel goes through the shared bot: its chat is confirmed by a code (T-433)
  const shared = editing !== undefined && usesSharedBot(editing);
  const storedChat = editing?.config.type === 'telegram' ? editing.config.chatId : null;
  const chatMoves = shared && draft.type === 'telegram' && storedChat !== null && draft.chatId.trim() !== storedChat;
  const reloadNote =
    reload === 'loading' ? t('proofReloading') : reload === 'idle' && reloaded && editing?.config.type === 'telegram' ? t('proofReloaded', { chat: editing.config.chatId }) : '';
  const secretOptions = secrets.data ?? [];
  const typeLabel = (type: ChannelType): string => t(`type_${type}`);

  return (
    <Dialog
      open
      title={title}
      onClose={onClose}
      dismissOnBackdrop={false}
      {...(editing === undefined ? {} : { initialFocus: nameRef })}
      actions={
        <>
          <span id={reasonId} className={tried && blocked ? 'al-save-note al-save-note-problem' : 'al-save-note'} role="status">{reason}</span>
          <Button variant="ghost" onClick={onClose}>{t('cancel')}</Button>
          <Button variant="primary" type="submit" form={formId} loading={save.isPending} disabled={unchanged || waitingForRead} aria-describedby={reason === '' ? undefined : reasonId}>
            {editing === undefined ? t('create') : t('save')}
          </Button>
        </>
      }
    >
      <form id={formId} className="al-dialog-form" noValidate onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {mode.kind === 'edit' && mode.created === true && editing !== undefined && shared && <p className="al-quiet">{t('createdConfirmChat', { name: editing.name })}</p>}
        {editing === undefined ? (
          <Field label={t('fType')}>
            {(f) => (
              <Select {...f} value={draft.type} onChange={(e) => { const v = CHANNEL_TYPES.find((c) => c === e.target.value); if (v !== undefined) change({ type: v }); }}>
                {CHANNEL_TYPES.map((c) => <option key={c} value={c}>{typeLabel(c)}</option>)}
              </Select>
            )}
          </Field>
        ) : (
          <DialogText>{t('fType')}: {typeLabel(draft.type)}</DialogText>
        )}
        <Field label={t('fName')} error={shown('name')} required>
          {(f) => <Input {...f} ref={nameRef} value={draft.name} maxLength={NAME_MAX} autoComplete="off" invalid={shown('name') !== undefined} onChange={(e) => { change({ name: e.target.value }, 'name'); }} />}
        </Field>
        <Toggle checked={draft.enabled} label={t('fEnabled')} onChange={(v) => { change({ enabled: v }); }} />

        {draft.type === 'telegram' && (
          <>
            <div className="al-two">
              <Field label={t('fChatId')} hint={t('hChatId')} error={shown('chatId')} required>
                {(f) => <Input {...f} className="al-mono" value={draft.chatId} maxLength={CHAT_ID_MAX} autoComplete="off" spellCheck={false} invalid={shown('chatId') !== undefined} onChange={(e) => { change({ chatId: e.target.value }, 'chatId'); }} />}
              </Field>
              <Field label={t('fTopicId')} hint={t('hTopicId')} error={shown('topicId')}>
                {(f) => <Input {...f} className="al-mono" value={draft.topicId} maxLength={10} inputMode="numeric" autoComplete="off" invalid={shown('topicId') !== undefined} onChange={(e) => { change({ topicId: e.target.value }, 'topicId'); }} />}
              </Field>
            </div>
            <Field label={t('fBotToken')} hint={t('hBotToken')} error={shown('botToken')}>
              {(f) => <Input {...f} className="al-mono" value={draft.botToken} maxLength={SECRET_NAME_MAX} list={listId} autoComplete="off" spellCheck={false} invalid={shown('botToken') !== undefined} onChange={(e) => { change({ botToken: e.target.value }, 'botToken'); }} />}
            </Field>
            {editing === undefined && draft.botToken.trim() === '' && <p className="al-quiet">{t('sharedBotNeedsCode')}</p>}
            {chatMoves && <p className="al-quiet">{t('chatMoveNeedsCode')}</p>}
            {shared && editing !== undefined && (
              <>
                <ChatProofPanel source={source} channel={editing} issueNow={mode.kind === 'edit' && mode.confirmChat === true} onConfirmed={confirmed} onStale={staleChannel} />
                {/* one live region, mounted empty with the panel and filled later, so the reading and its result are announced */}
                <p className={reloadNote === '' ? 'al-sr' : 'al-quiet'} role="status">{reloadNote}</p>
                {reload === 'failed' && (
                  <Banner tone="problem" icon={<Warning size={20} />} title={t('proofReloadFailed')} announce="assertive" action={<Button variant="secondary" onClick={() => { void readAgain(); }}>{t('retry')}</Button>}>
                    {t('proofReloadFailedText')}
                  </Banner>
                )}
              </>
            )}
          </>
        )}

        {draft.type === 'email' && (
          <Field label={t('fAddresses')} hint={t('hAddresses', { max: MAX_EMAIL_ADDRESSES })} error={shown('addresses')} required>
            {(f) => <Textarea {...f} rows={3} value={draft.addresses} maxLength={ADDRESSES_MAX} autoComplete="off" spellCheck={false} invalid={shown('addresses') !== undefined} onChange={(e) => { change({ addresses: e.target.value }, 'addresses'); }} />}
          </Field>
        )}

        {draft.type === 'webhook' && (
          <>
            <Field
              label={t('fUrl')}
              hint={editing === undefined ? t('hUrlNew') : editing.config.type === 'webhook' && editing.config.host !== '' ? t('hUrlEdit', { host: editing.config.host }) : t('hUrlEditNoHost')}
              error={shown('url')}
              // an edit that changes the webhook config sends the URL again (the stored one is never read back): then it is required too
              required={editing === undefined || configChanged(draft, editing)}
            >
              {(f) => <Input {...f} className="al-mono" type="url" value={draft.url} maxLength={URL_MAX} autoComplete="off" spellCheck={false} invalid={shown('url') !== undefined} onChange={(e) => { change({ url: e.target.value }, 'url'); }} />}
            </Field>
            <Field label={t('fHmac')} hint={t('hHmac')} error={shown('hmacSecret')}>
              {(f) => <Input {...f} className="al-mono" value={draft.hmacSecret} maxLength={SECRET_NAME_MAX} list={listId} autoComplete="off" spellCheck={false} invalid={shown('hmacSecret') !== undefined} onChange={(e) => { change({ hmacSecret: e.target.value }, 'hmacSecret'); }} />}
            </Field>
          </>
        )}

        {draft.type === 'push' && <p className="al-quiet">{t('pushNote')}</p>}

        {needsSecrets && (
          <datalist id={listId} aria-label={t('secretsSuggest')}>
            {secretOptions.map((s) => <option key={s.name} value={s.name} />)}
          </datalist>
        )}
        {failure !== null && <FailureBanner failure={failure} />}
      </form>
    </Dialog>
  );
}

/** The contract refused the body the dialog built: never sent. */
class ContractGate extends Error {
  constructor() {
    super('alerting: the channel body does not match the contract');
    this.name = 'ContractGate';
  }
}
