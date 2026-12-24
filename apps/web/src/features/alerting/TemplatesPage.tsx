import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Segmented } from '@dozor/ui/segmented';
import { Tag } from '@dozor/ui/tag';
import { Textarea } from '@dozor/ui/textarea';
import { NOTIFY_EVENTS, type TemplateChannel, type TemplateError } from '@dozor/core/notify';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useDeferredValue, useId, useMemo, useRef, useState } from 'react';
import { isAbort, queryKey, useLeaveGuard, useSession } from '../../app/public';
import { messages } from './messages';
import { LeaveDialog, Loading, LoadError, PageHead, SaveBar, SaveFailure } from './parts';
import { buildPreview, checkBody, insertVariable, lineColumn, toPreviewNodes, type PreviewNode, MAX_TEMPLATE_LENGTH, N5_VARIABLES, TEMPLATE_CHANNELS, type PreviewState } from './preview';
import { readSaveProblem, useRights, type SaveProblem } from './problems';
import type { AlertingSource } from './source';
import { useAlertingSource } from './useSource';

type T = ReturnType<typeof messages.useT>;

const ERROR_KEYS = {
  'template.too_long': 'tplErrTooLong',
  'template.unsafe_character': 'tplErrUnsafe',
  'template.empty': 'tplErrEmpty',
  'template.render.empty': 'tplErrEmpty',
  'template.unclosed_tag': 'tplErrUnclosedTag',
  'template.empty_tag': 'tplErrEmptyTag',
  'template.bad_path': 'tplErrBadPath',
  'template.unknown_variable': 'tplErrUnknownVariable',
  'template.unknown_filter': 'tplErrUnknownFilter',
  'template.unclosed_section': 'tplErrSection',
  'template.unexpected_close': 'tplErrSection',
  'template.mismatched_close': 'tplErrSection',
  'template.too_deep': 'tplErrSection',
  'template.section_filter': 'tplErrSection',
  'template.html.tag_not_allowed': 'tplErrHtml',
  'template.html.unbalanced': 'tplErrHtml',
  'template.html.unterminated_tag': 'tplErrHtml',
  'template.html.nested_link': 'tplErrHtml',
  'template.html.bad_entity': 'tplErrHtml',
  'template.render.too_large': 'tplNoteTooLarge',
  'template.render.telegram_limit': 'tplNoteTooLarge',
  'template.render.bad_time_zone': 'tplNoteZone',
} as const;

export function templateErrorText(t: T, e: TemplateError, source: string): string {
  const key = e.code in ERROR_KEYS ? ERROR_KEYS[e.code as keyof typeof ERROR_KEYS] : 'tplErrOther';
  const name = e.name === undefined ? '' : ` ${e.name}`;
  return `${t(key)}${name} (${t('tplPosition', lineColumn(source, e.index))})`;
}

/** The drafts without one pair. */
function without<V>(drafts: Readonly<Record<string, V>>, pair: string): Record<string, V> {
  return Object.fromEntries(Object.entries(drafts).filter(([k]) => k !== pair));
}

const pairKey = (event: string, channel: string): string => `${event}/${channel}`;

function isTemplateChannel(v: string): v is TemplateChannel {
  return (TEMPLATE_CHANNELS as readonly string[]).includes(v);
}

/** The elements of the tokenizer of preview.ts: a closed set of tags, no attributes, no links that go anywhere. */
function Nodes({ nodes }: { nodes: readonly PreviewNode[] }) {
  return (
    <>
      {nodes.map((n, i) => {
        if (typeof n === 'string') return n;
        const kids = <Nodes nodes={n.children} />;
        switch (n.tag) {
          case 'br': return <br key={i} />;
          case 'link': return <span key={i} className="al-link">{kids}</span>;
          case 'spoiler': return <span key={i} className="al-spoiler">{kids}</span>;
          case 'strong': return <strong key={i}>{kids}</strong>;
          case 'em': return <em key={i}>{kids}</em>;
          case 'u': return <u key={i}>{kids}</u>;
          case 's': return <s key={i}>{kids}</s>;
          case 'code': return <code key={i}>{kids}</code>;
          case 'pre': return <pre key={i}>{kids}</pre>;
          case 'blockquote': return <blockquote key={i}>{kids}</blockquote>;
          case 'p': return <p key={i}>{kids}</p>;
          case 'ul': return <ul key={i}>{kids}</ul>;
          case 'ol': return <ol key={i}>{kids}</ol>;
          case 'li': return <li key={i}>{kids}</li>;
          case 'h1': return <h4 key={i}>{kids}</h4>;
          case 'h2': return <h4 key={i}>{kids}</h4>;
          case 'h3': return <h4 key={i}>{kids}</h4>;
        }
      })}
    </>
  );
}

/**
 * The message as the recipient sees it: a Telegram-like bubble with its buttons (mockup N5), a mail card, a push banner. The markup of
 * core's output goes through the tokenizer to React elements; the text of a push, and of an email that was cut to text, stays text.
 */
export function PreviewBox({ state, channel, source }: { state: PreviewState; channel: TemplateChannel; source: string }) {
  const t = messages.useT();
  if (state.kind === 'empty') return <p className="al-quiet">{t('previewEmpty')}</p>;
  if (state.kind === 'invalid') {
    return (
      <Banner tone="notice" title={t('previewInvalid')}>
        <ul className="al-errors">{state.errors.slice(0, 5).map((e, i) => <li key={`${e.code}-${i}`}>{templateErrorText(t, e, source)}</li>)}</ul>
      </Banner>
    );
  }
  const asText = channel === 'push' || (channel === 'email' && state.truncated);
  const nodes: readonly PreviewNode[] = asText ? [state.text] : toPreviewNodes(state.text);
  return (
    <>
      <div className={`al-preview al-preview-${channel}`} role="group" aria-label={t('previewLabel')}>
        <div className="al-msg"><Nodes nodes={nodes} /></div>
        {channel === 'telegram' && (
          <div className="al-bubble-buttons" aria-hidden="true"><span>{t('btnTake')}</span><span>{t('btnOpen')}</span></div>
        )}
      </div>
      {state.truncated && <p className="al-quiet">{t('previewTruncated')}</p>}
      {state.problems.length > 0 && <ul className="al-errors al-quiet">{state.problems.slice(0, 5).map((e, i) => <li key={`${e.code}-${i}`}>{templateErrorText(t, e, source)}</li>)}</ul>}
    </>
  );
}

/** N5. */
export function TemplatesView({ source }: { source: AlertingSource }) {
  const t = messages.useT();
  const rights = useRights('admin');
  const { company } = useSession();
  const client = useQueryClient();
  const scope = useMemo(() => ({ orgId: company?.id ?? '', envId: null }), [company?.id]);
  const [event, setEvent] = useState<string>(NOTIFY_EVENTS[0] ?? 'warning');
  const [channel, setChannel] = useState<TemplateChannel>('telegram');
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});
  const [problems, setProblems] = useState<Readonly<Record<string, SaveProblem>>>({});
  const [notices, setNotices] = useState<Readonly<Record<string, string>>>({});
  const area = useRef<HTMLTextAreaElement>(null);
  const bodyId = useId();
  const key = queryKey(scope, 'templates', event, channel);
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => source.getTemplate(event, channel, signal), retry: (n, e) => !isAbort(e) && n < 1 });
  const pair = pairKey(event, channel);
  const saved = query.data?.body ?? null;
  const body = drafts[pair] ?? saved ?? '';
  const dirty = Object.keys(drafts).length > 0;
  const thisDirty = pair in drafts;
  const blocker = useLeaveGuard(dirty);
  const deferred = useDeferredValue(body);
  const timeZone = company?.timezone ?? 'UTC';
  const errors = useMemo(() => (body.trim() === '' ? [] : checkBody(body, channel)), [body, channel]);
  const preview = useMemo(() => buildPreview(deferred, channel, timeZone), [deferred, channel, timeZone]);

  const setBody = (next: string): void => {
    setProblems((p) => without(p, pair));
    setNotices((n) => without(n, pair));
    setDrafts((d) => (next === saved ? without(d, pair) : { ...without(d, pair), [pair]: next }));
  };

  // The pair is part of the variables: a save that finishes after the user moved to another pair still lands on its own pair.
  const mutation = useMutation({
    mutationFn: (v: { event: string; channel: string; body: string }) => source.putTemplate(v.event, v.channel, v.body),
    onSuccess: async (next, v) => {
      const at = pairKey(v.event, v.channel);
      const pairQuery = queryKey(scope, 'templates', v.event, v.channel);
      // T-462: a read of this pair still under way (the re-read after an unknown outcome is not awaited, so a retry can succeed before
      // it answers) started before this save: cancelled first, or its older text would land on top of the saved one. setQueryData does not.
      await client.cancelQueries({ queryKey: pairQuery });
      client.setQueryData(pairQuery, next);
      // the draft goes only if it is still what was sent; text typed meanwhile stays
      setDrafts((d) => (d[at] === v.body ? without(d, at) : d));
      setProblems((p) => without(p, at));
      setNotices((n) => ({ ...n, [at]: t('saved') }));
    },
    onError: (error, v) => {
      const at = pairKey(v.event, v.channel);
      const next = readSaveProblem(error);
      setProblems((p) => ({ ...p, [at]: next }));
      // the drafts are their own state: a late read changes only the saved text under them. Not awaited (T-462): an awaited onError
      // keeps the mutation pending, so the save bar would stay busy for the whole re-read.
      if (next.kind === 'unknown') void client.invalidateQueries({ queryKey: queryKey(scope, 'templates', v.event, v.channel) });
    },
  });
  const problem = problems[pair] ?? null;

  const reason = body.trim() === '' ? t('blockedEmpty') : errors.length > 0 ? t('blockedTemplate', { count: errors.length }) : null;
  const sizeLeft = MAX_TEMPLATE_LENGTH - body.length;

  return (
    <div className="al-page">
      <PageHead title={t('tplTitle')} lead={t('tplLead')}>
        {rights.canEdit && query.isSuccess && (
          <SaveBar dirty={thisDirty} blockedReason={reason} saving={mutation.isPending && mutation.variables.event === event && mutation.variables.channel === channel} reasonId={`${bodyId}-reason`} onDiscard={() => { setDrafts((d) => without(d, pair)); setProblems((p) => without(p, pair)); }} onSave={() => { mutation.mutate({ event, channel, body }); }} />
        )}
      </PageHead>
      {!rights.canEdit && <p className="al-quiet">{t('readOnlyNote')}</p>}
      {problem !== null && <SaveFailure problem={problem} />}
      <div role="status" className="al-notice">{notices[pair] ?? ''}</div>

      <div className="al-tpl">
        <Card kicker={t('kTemplates')} className="al-card al-tpl-list">
          <ul className="al-list" aria-label={t('kTemplates')}>
            {NOTIFY_EVENTS.map((ev) => {
              const changed = Object.keys(drafts).some((k) => k.startsWith(`${ev}/`));
              return (
                <li key={ev}>
                  <button type="button" className="al-tpl-item" aria-current={ev === event ? 'true' : undefined} onClick={() => { setEvent(ev); }}>
                    {t(`ev_${ev}`)}{changed && <span className="al-quiet"> · {t('changed')}</span>}
                  </button>
                </li>
              );
            })}
          </ul>
        </Card>

        <Card kicker={`${t(`ev_${event as (typeof NOTIFY_EVENTS)[number]}`)}`} className="al-card">
          <Segmented
            label={t('tplChannel')}
            value={channel}
            options={TEMPLATE_CHANNELS.map((c) => ({ value: c, label: t(`type_${c}`) }))}
            onChange={(v) => { if (isTemplateChannel(v)) { setChannel(v); } }}
          />
          <p className="al-quiet">{t('webhookNote')}</p>
          {query.isPending ? <Loading /> : query.isError ? <LoadError onRetry={() => { void query.refetch(); }} /> : (
            <>
              <label htmlFor={bodyId} className="al-label">{t('tplBody')}</label>
              <Textarea
                id={bodyId}
                ref={area}
                className="al-body"
                rows={8}
                value={body}
                readOnly={!rights.canEdit}
                invalid={errors.length > 0}
                spellCheck={false}
                aria-describedby={`${bodyId}-help`}
                onChange={(e) => { setBody(e.target.value); }}
              />
              <p id={`${bodyId}-help`} className={sizeLeft < 0 ? 'al-err' : 'al-quiet'}>{sizeLeft < 0 ? t('tplOver', { over: -sizeLeft }) : t('tplSize', { left: sizeLeft, max: MAX_TEMPLATE_LENGTH })}</p>
              {errors.length > 0 && <ul className="al-errors al-err" aria-label={t('tplErrors')}>{errors.slice(0, 5).map((e, i) => <li key={`${e.code}-${i}`}>{templateErrorText(t, e, body)}</li>)}</ul>}
              <div className="al-vars">
                <span className="al-row-hint">{t('tplVariables')}</span>
                <div className="al-tags">
                  {N5_VARIABLES.map((v) => rights.canEdit ? (
                    <button key={v} type="button" className="al-chip al-mono" aria-label={t('insertVariable', { name: v })} onClick={() => {
                      const el = area.current;
                      const r = insertVariable(body, v, el?.selectionStart ?? body.length, el?.selectionEnd ?? body.length);
                      setBody(r.body);
                      requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(r.caret, r.caret); });
                    }}>{v}</button>
                  ) : <Tag key={v} variant="outline" className="al-mono">{v}</Tag>)}
                </div>
              </div>
            </>
          )}
        </Card>

        <Card kicker={t('kPreview', { channel: t(`type_${channel}`) })} className="al-card">
          {query.isSuccess ? <PreviewBox state={preview} channel={channel} source={deferred} /> : <p className="al-quiet">{t('previewWaiting')}</p>}
          <p className="al-quiet">{t('previewNote')}</p>
          {saved !== null && thisDirty && (
            <Button variant="ghost" onClick={() => { setBody(saved); }}>{t('resetToSaved')}</Button>
          )}
        </Card>
      </div>
      <LeaveDialog blocker={blocker} />
    </div>
  );
}

export default function TemplatesPage() {
  const source = useAlertingSource();
  return source === null ? null : <TemplatesView source={source} />;
}
