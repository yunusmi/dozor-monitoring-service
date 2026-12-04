import { useMutation } from '@tanstack/react-query';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Checkbox } from '@dozor/ui/checkbox';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useMemo, useState, type FormEvent } from 'react';
import { useActionKey } from '../../app/public';
import { copyRequestIsValid, type CopyFlags, type CopyPreviewRecord, type CopyRequest, type EnvironmentRecord } from './contract';
import { messages } from './messages';
import { cleanName, keyProblem, nameProblem, rulePatternProblem, suggestKey, type Named, type RuleProblem } from './names';
import type { EnvironmentsSource } from './source';
import { failureText, isVanished, readServerProblem, useRefreshEnvironments, type ServerProblem } from './useEnvironments';

export interface CopyDialogProps {
  source: EnvironmentsSource;
  /** Environments the member may copy from (never empty: the dialog is not offered without one). */
  sources: readonly Named[];
  /** Every environment of the company (for the uniqueness check). */
  existing: readonly Named[];
  initialSourceId: string;
  onClose: () => void;
  onDone: (env: EnvironmentRecord) => void;
}

/** Cap of rows drawn at once: the preview may hold up to 1000 services. The rows that need a manual edit always come first. */
export const PREVIEW_ROWS = 200;

type MessageKey = Parameters<ReturnType<typeof messages.useT>>[0];
const NAME_ERRORS: Record<'required' | 'invalid' | 'taken', MessageKey> = { required: 'nameRequired', invalid: 'nameInvalid', taken: 'nameTaken' };
const KEY_ERRORS: Record<'required' | 'invalid' | 'taken', MessageKey> = { required: 'keyRequired', invalid: 'keyInvalid', taken: 'keyTaken' };
const SERVICE = '{service}';

/**
 * The identity of a selection: everything that goes into the request, plus the source. The preview remembers the fingerprint it was
 * built for, and Apply compares it with the CURRENT one, so a preview of another selection never unlocks Apply.
 */
export function selectionFingerprint(sourceId: string, request: CopyRequest): string {
  return JSON.stringify([sourceId, request.name, request.key, request.rewrite.from, request.rewrite.to, request.copy.checks, request.copy.rules, request.copy.secrets, request.copy.oncall]);
}

interface Preview {
  readonly fingerprint: string;
  readonly data: CopyPreviewRecord;
}

/** S1, the "Новое окружение" panel: copy an environment with a host rewrite rule. Preview (dry run) first; Apply only for the same selection. */
export function CopyDialog({ source, sources, existing, initialSourceId, onClose, onDone }: CopyDialogProps) {
  const t = messages.useT();
  const refresh = useRefreshEnvironments();
  const action = useActionKey();
  const [sourceId, setSourceId] = useState(initialSourceId);
  const [name, setName] = useState('');
  const [key, setKey] = useState('');
  const [keyTouched, setKeyTouched] = useState(false);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  // BUSINESS_LOGIC 2 defaults: checks and rules yes, secrets and on-call no
  const [flags, setFlags] = useState<CopyFlags>({ checks: true, rules: true, secrets: false, oncall: false });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [asked, setAsked] = useState(false);
  const [server, setServer] = useState<ServerProblem | null>(null);
  const [previewProblem, setPreviewProblem] = useState<ServerProblem | null>(null);

  const request = useMemo<CopyRequest>(() => ({ name: cleanName(name), key: key.trim(), rewrite: { from: from.trim(), to: to.trim() }, copy: flags }), [name, key, from, to, flags]);
  const fingerprint = selectionFingerprint(sourceId, request);

  const nameError = nameProblem(name, existing);
  const keyError = keyProblem(key, existing);
  const fromProblem = rulePatternProblem(request.rewrite.from);
  const toProblem = rulePatternProblem(request.rewrite.to);
  const fromOk = fromProblem === null;
  const toOk = toProblem === null;
  const valid = nameError === null && keyError === null && fromOk && toOk && copyRequestIsValid(request);

  const current = preview !== null && preview.fingerprint === fingerprint ? preview.data : null;
  const stale = preview !== null && current === null;

  const previewMutation = useMutation({
    mutationFn: (ask: { fingerprint: string; request: CopyRequest; sourceId: string }) => source.previewCopy(ask.sourceId, ask.request).then((data): Preview => ({ fingerprint: ask.fingerprint, data })),
    onSuccess: (result) => { setPreview(result); setPreviewProblem(null); },
    onError: (error) => {
      const problem = readServerProblem(error);
      // a taken name or key is a field error, not a failed preview
      if (problem.kind === 'conflict') setServer(problem);
      else {
        setPreviewProblem(problem);
        // the source is gone (archived elsewhere): show the real list
        if (isVanished(problem)) void refresh();
      }
    },
  });

  const applyMutation = useMutation({
    mutationFn: (sent: { sourceId: string; request: CopyRequest }) => source.copy(sent.sourceId, sent.request, action.key()),
    onSuccess: async (env) => {
      action.settle();
      await refresh();
      onDone(env);
    },
    onError: async (error) => {
      action.settle(error);
      const problem = readServerProblem(error);
      setServer(problem);
      // an unknown outcome (the copy may exist already) or a source that is gone (not_found, archived elsewhere): look at the server's list instead of guessing
      if (problem.kind === 'unknown' || isVanished(problem)) await refresh();
    },
  });

  const busy = previewMutation.isPending || applyMutation.isPending;
  const canApply = current !== null && valid && !busy;

  const runPreview = (): void => {
    setAsked(true);
    if (!valid || busy) return;
    setServer(null);
    setPreviewProblem(null);
    previewMutation.mutate({ fingerprint, request, sourceId });
  };
  const runApply = (): void => {
    // the same guard as the disabled button: a preview of THIS selection, nothing else unlocks it (Enter, a stale click)
    if (!canApply) return;
    setServer(null);
    applyMutation.mutate({ sourceId, request });
  };
  // Enter in a field asks for the preview; it never applies
  const onSubmit = (e: FormEvent): void => {
    e.preventDefault();
    runPreview();
  };
  const changed = (): void => { setServer(null); };

  const nameText = server?.kind === 'conflict' && server.field === 'name' ? t('nameTaken') : nameError === null || (!asked && nameError === 'required') ? null : t(NAME_ERRORS[nameError]);
  const keyText = server?.kind === 'conflict' && server.field === 'key' ? t('keyTaken') : keyError === null || (!asked && keyError === 'required') ? null : t(KEY_ERRORS[keyError]);
  const ruleText = (problem: RuleProblem | null, value: string, side: 'from' | 'to'): string | null => {
    if (problem === null || (!asked && value === '')) return null;
    if (problem === 'invalid') return t('ruleInvalid', { service: SERVICE });
    if (problem === 'braces') return t('ruleBraces', { service: SERVICE });
    return t(side === 'from' ? 'ruleNeedsService' : 'ruleToNeedsService', { service: SERVICE });
  };
  const fromText = ruleText(fromProblem, from, 'from');
  const toText = ruleText(toProblem, to, 'to');
  const failure = applyMutation.isError && server !== null && server.kind !== 'conflict' ? server : null;

  const items = current?.items ?? [];
  const manual = items.filter((i) => !i.matched);
  const ordered = [...manual, ...items.filter((i) => i.matched)];
  const shown = ordered.slice(0, PREVIEW_ROWS);

  return (
    <Dialog
      open
      onClose={() => { if (!busy) onClose(); }}
      title={t('copyTitle')}
      className="env-copy-dialog"
      dismissOnBackdrop={false}
      actions={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('cancel')}</Button>
          <Button variant="secondary" onClick={runPreview} loading={previewMutation.isPending} disabled={applyMutation.isPending}>
            {previewMutation.isPending ? t('previewing') : preview === null ? t('previewButton') : t('previewRefresh')}
          </Button>
          <Button variant="primary" onClick={runApply} loading={applyMutation.isPending} disabled={!canApply && !applyMutation.isPending} aria-describedby="env-apply-hint">
            {applyMutation.isPending ? t('applying') : t('applySubmit')}
          </Button>
        </>
      }
    >
      <form className="env-form" onSubmit={onSubmit} noValidate>
        <DialogText>{t('copyLead')}</DialogText>
        {failure !== null && (
          <Banner tone="notice" icon={<Warning size={20} />} title={failureText(failure, t, true).title} announce="assertive">
            {failureText(failure, t, true).text}
          </Banner>
        )}
        <Field label={t('sourceLabel')}>
          {(control) => (
            <Select {...control} value={sourceId} onChange={(e) => { setSourceId(e.target.value); changed(); }}>
              {sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          )}
        </Field>
        <Field label={t('newNameLabel')} hint={t('nameHint')} error={nameText} required>
          {(control) => (
            <Input
              {...control}
              value={name}
              maxLength={200}
              autoComplete="off"
              onChange={(e) => {
                setName(e.target.value);
                if (!keyTouched) setKey(suggestKey(e.target.value));
                changed();
              }}
            />
          )}
        </Field>
        <Field label={t('keyLabel')} hint={t('keyHint')} error={keyText} required>
          {(control) => (
            <Input {...control} value={key} maxLength={64} autoComplete="off" spellCheck={false} className="env-mono" onChange={(e) => { setKey(e.target.value); setKeyTouched(true); changed(); }} />
          )}
        </Field>

        <fieldset className="env-group">
          <legend>{t('ruleTitle')}</legend>
          <p className="env-quiet">{t('ruleHint', { service: SERVICE })}</p>
          <div className="env-rule">
            <Field label={t('ruleFrom')} error={fromText} required>
              {(control) => <Input {...control} value={from} maxLength={253} autoComplete="off" spellCheck={false} className="env-mono" placeholder={t('ruleFromPlaceholder', { service: SERVICE })} onChange={(e) => { setFrom(e.target.value); changed(); }} />}
            </Field>
            <Field label={t('ruleTo')} error={toText} required>
              {(control) => <Input {...control} value={to} maxLength={253} autoComplete="off" spellCheck={false} className="env-mono" placeholder={t('ruleToPlaceholder', { service: SERVICE })} onChange={(e) => { setTo(e.target.value); changed(); }} />}
            </Field>
          </div>
        </fieldset>

        <fieldset className="env-group">
          <legend>{t('flagsLegend')}</legend>
          <Checkbox label={t('flagChecks')} checked={flags.checks} onChange={(e) => { setFlags({ ...flags, checks: e.target.checked }); }} />
          <Checkbox label={t('flagRules')} checked={flags.rules} onChange={(e) => { setFlags({ ...flags, rules: e.target.checked }); }} />
          <Checkbox label={t('flagSecrets')} checked={flags.secrets} onChange={(e) => { setFlags({ ...flags, secrets: e.target.checked }); }} />
          <p className="env-quiet env-flag-hint">{t('flagSecretsHint')}</p>
          <Checkbox label={t('flagOncall')} checked={flags.oncall} onChange={(e) => { setFlags({ ...flags, oncall: e.target.checked }); }} />
        </fieldset>
        {/* Enter submits the preview; there is deliberately no implicit "apply" */}
        <button type="submit" hidden tabIndex={-1} aria-hidden="true" />
      </form>

      <section className="env-preview" aria-labelledby="env-preview-title" aria-busy={previewMutation.isPending ? true : undefined}>
        <h3 id="env-preview-title" className="env-preview-title">{t('previewTitle')}</h3>
        <div role="status" className="env-preview-status">
          {previewMutation.isPending && t('previewing')}
          {!previewMutation.isPending && stale && t('previewStale')}
        </div>
        {previewProblem !== null && !previewMutation.isPending && (
          <Banner
            tone="notice"
            icon={<Warning size={20} />}
            title={t('previewFailedTitle')}
            announce="assertive"
            {...(previewProblem.kind === 'forbidden' || isVanished(previewProblem) ? {} : { action: <Button variant="ghost" onClick={runPreview}>{t('retry')}</Button> })}
          >
            {previewProblem.kind === 'forbidden' ? t('previewForbidden') : isVanished(previewProblem) ? t('previewGoneText') : t('previewFailedText')}
          </Banner>
        )}
        {current !== null && (
          <>
            {items.length === 0 ? (
              <p className="env-quiet">{t('previewEmpty')}</p>
            ) : (
              <>
                <p className="env-preview-summary">{t('previewSummary', { count: items.length, matched: items.length - manual.length, manual: manual.length })}</p>
                {manual.length > 0 && (
                  <Banner tone="notice" icon={<Warning size={20} />} title={t('previewManualTitle')}>{t('previewManualText')}</Banner>
                )}
                <ul className="env-preview-list" tabIndex={0} aria-label={t('previewListLabel')}>
                  {shown.map((item) => (
                    <li key={item.service_id} className="env-preview-row" data-matched={item.matched ? 'true' : 'false'}>
                      <span className="env-preview-name">{item.service_name}</span>
                      <span className="env-preview-urls env-mono">
                        <span>{item.from_url}</span>
                        <span aria-hidden="true"> → </span>
                        <span className="dz-sr-only">{t('ruleTo')}: </span>
                        <span>{item.to_url}</span>
                      </span>
                      <Tag variant={item.matched ? 'neutral' : 'accent'}>{item.matched ? t('previewMatched') : t('previewUnmatched')}</Tag>
                    </li>
                  ))}
                </ul>
                {ordered.length > shown.length && <p className="env-quiet">{t('previewMore', { count: ordered.length - shown.length })}</p>}
              </>
            )}
          </>
        )}
        <p id="env-apply-hint" className="env-quiet">{canApply || applyMutation.isPending ? '' : valid ? t('applyNeedsPreview') : asked ? t('fixFields') : t('applyNeedsPreview')}</p>
      </section>
    </Dialog>
  );
}
