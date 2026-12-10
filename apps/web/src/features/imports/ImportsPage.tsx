import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Segmented } from '@dozor/ui/segmented';
import { BellRinging } from '@phosphor-icons/react/dist/ssr/BellRinging';
import { ChartLineUp } from '@phosphor-icons/react/dist/ssr/ChartLineUp';
import { CheckCircle } from '@phosphor-icons/react/dist/ssr/CheckCircle';
import { Fire } from '@phosphor-icons/react/dist/ssr/Fire';
import { Heartbeat } from '@phosphor-icons/react/dist/ssr/Heartbeat';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from 'react';
import { ErrorScreen, isAbort, useActionKey, useApi, useSession } from '../../app/public';
import { failureOf, type Failure } from './errors';
import { messages, type MessageKey } from './messages';
import { MAX_ROWS, canImport, fileTooLarge, sourceInfo, SOURCES, tokenIsValid, urlIsValid } from './model';
import { createHttpImportsSource, type ImportPreviewData, type ImportRequest, type ImportResultData, type ImportSourceId, type ImportsSource } from './source';
import './imports.css';

type T = ReturnType<typeof messages.useT>;
type Mode = 'file' | 'url';

const SOURCE_TEXT: Record<ImportSourceId, { name: MessageKey; how: MessageKey }> = {
  grafana: { name: 'srcGrafana', how: 'srcGrafanaHow' },
  'uptime-kuma': { name: 'srcUptimeKuma', how: 'srcUptimeKumaHow' },
  prometheus: { name: 'srcPrometheus', how: 'srcPrometheusHow' },
  pagerduty: { name: 'srcPagerduty', how: 'srcPagerdutyHow' },
};
const SOURCE_ICON: Record<ImportSourceId, ReactNode> = {
  grafana: <ChartLineUp size={22} aria-hidden="true" />,
  'uptime-kuma': <Heartbeat size={22} aria-hidden="true" />,
  prometheus: <Fire size={22} aria-hidden="true" />,
  pagerduty: <BellRinging size={22} aria-hidden="true" />,
};
const KIND_TEXT: Record<string, MessageKey> = {
  service: 'kindService', http: 'kindHttp', ssl: 'kindSsl', schedule: 'kindSchedule', escalation_policy: 'kindPolicy', binding: 'kindBinding', monitor: 'kindMonitor',
};
const kindText = (t: T, kind: string): string => {
  const key = Object.hasOwn(KIND_TEXT, kind) ? KIND_TEXT[kind] : undefined;
  return key === undefined ? `${t('kindOther')} (${kind})` : t(key);
};

/** Keeps password managers from saving or filling the token. */
const NO_MANAGER = { 'data-1p-ignore': true, 'data-lpignore': 'true', 'data-bwignore': true, 'data-form-type': 'other' } as const;

/** Reads the text of a file; rejects when the browser cannot read it. */
function readText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new TypeError('imports: not text'));
    };
    reader.onerror = () => { reject(new TypeError('imports: unreadable file')); };
    reader.readAsText(file);
  });
}

interface FieldErrors { file?: MessageKey; url?: MessageKey; token?: MessageKey }

function Rows<R extends { kind: string; name: string }>({ t, rows, extra }: { t: T; rows: readonly R[]; extra: (row: R) => ReactNode }) {
  const shown = rows.slice(0, MAX_ROWS);
  return (
    <>
      <ul className="imports-rows">
        {shown.map((row, i) => (
          <li key={i} className="imports-row">
            <span className="imports-row-main">
              <span className="imports-row-name">{row.name}</span>
              <span className="imports-row-kind">{kindText(t, row.kind)}</span>
            </span>
            <span className="imports-row-extra">{extra(row)}</span>
          </li>
        ))}
      </ul>
      {rows.length > shown.length && <p className="imports-more">{t('more', { count: rows.length - shown.length, shown: shown.length })}</p>}
    </>
  );
}

function Section({ t, title, count, problem = false, children }: { t: T; title: string; count: number; problem?: boolean; children: ReactNode }) {
  return (
    <section className={`imports-section${problem ? " imports-section-problem" : ""}`} aria-label={title}>
      <h3 className="imports-kicker">
        {problem ? <Warning size={14} aria-hidden="true" /> : <CheckCircle size={14} aria-hidden="true" />}
        {title} <span className="imports-count">{count}</span>
      </h3>
      {count === 0 ? <p className="imports-quiet">{t('none')}</p> : children}
    </section>
  );
}

function Preview({ t, preview, sourceName }: { t: T; preview: ImportPreviewData; sourceName: string }) {
  const { found, mapped, skipped } = preview;
  return (
    <div className="imports-preview">
      <h2 className="imports-subtitle">{t('previewTitle', { source: sourceName })}</h2>
      {found.length === 0 && mapped.length === 0 && skipped.length === 0 ? (
        <div className="imports-empty"><strong>{t('previewEmptyTitle')}</strong><span>{t('previewEmptyText')}</span></div>
      ) : (
        <>
          <p className="imports-summary">{t('summary', { found: found.length, mapped: mapped.length, skipped: skipped.length })}</p>
          <Section t={t} title={t('found')} count={found.length}><Rows t={t} rows={found} extra={() => null} /></Section>
          <Section t={t} title={t('mapped')} count={mapped.length}><Rows t={t} rows={mapped} extra={(r) => t('mapArrow', { target: r.target })} /></Section>
          <Section t={t} title={t('skipped')} count={skipped.length} problem><Rows t={t} rows={skipped} extra={(r) => t('skipReason', { reason: r.reason })} /></Section>
        </>
      )}
    </div>
  );
}

function Result({ t, result }: { t: T; result: ImportResultData }) {
  return (
    <div className="imports-preview">
      <h2 className="imports-subtitle">{t('resultTitle')}</h2>
      {result.created.length === 0 ? (
        <p className="imports-quiet">{t('resultNothing')}</p>
      ) : (
        <ul className="imports-rows">
          {result.created.map(([kind, count]) => <li key={kind} className="imports-row">{t('resultCreated', { kind: kindText(t, kind), count })}</li>)}
        </ul>
      )}
      <Section t={t} title={t('resultSkipped', { count: result.skipped.length })} count={result.skipped.length} problem>
        <Rows t={t} rows={result.skipped} extra={(r) => t('skipReason', { reason: r.reason })} />
      </Section>
    </div>
  );
}

/**
 * Q3. `source` is the explicit parameter of the API (tests and demo bring a fake).
 * The token lives in the state of this form only until the request that carries it ends, then it is cleared (a dry run and an apply
 * are two requests, so the token is asked for twice). It is never put in storage, the address, a query key or a log.
 */
export function ImportsView({ source }: { source: ImportsSource }) {
  const t = messages.useT();
  const { company } = useSession();
  const allowed = canImport(company?.role, company?.unrestrictedScope);
  const action = useActionKey();

  const [sourceId, setSourceId] = useState<ImportSourceId>('grafana');
  const [mode, setMode] = useState<Mode>('url');
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [errors, setErrors] = useState<FieldErrors>({});
  const [preview, setPreview] = useState<ImportPreviewData | null>(null);
  const [result, setResult] = useState<ImportResultData | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busy, setBusy] = useState<'read' | 'apply' | null>(null);
  const [notice, setNotice] = useState('');
  const [fileKey, setFileKey] = useState(0);
  const controller = useRef<AbortController | null>(null);
  /** Set synchronously: a second click before the first render must not send a second request. */
  const running = useRef(false);
  useEffect(() => () => { controller.current?.abort(); }, []);

  if (!allowed) return <ErrorScreen kind="forbidden" />;

  const info = sourceInfo(sourceId);
  const effectiveMode: Mode = info.urlAllowed ? mode : 'file';
  const sourceName = t(SOURCE_TEXT[sourceId].name);

  /** The inputs changed: a preview made from the old ones, a result and the key of an apply of them are no longer the user's action. */
  const resetOutcome = (): void => {
    setPreview(null);
    setResult(null);
    setFailure(null);
    setNotice('');
    action.settle();
  };

  const pickSource = (id: ImportSourceId): void => {
    if (busy !== null) return;
    setSourceId(id);
    setToken('');
    setErrors({});
    if (!sourceInfo(id).urlAllowed) setMode('file');
    resetOutcome();
  };
  const pickMode = (next: Mode): void => {
    if (busy !== null) return;
    setMode(next);
    setToken('');
    setErrors({});
    resetOutcome();
  };
  const pickFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const chosen = event.target.files?.[0] ?? null;
    resetOutcome();
    if (chosen === null) { setFile(null); setErrors({}); return; }
    // the limit is checked here, before anything is read or sent
    if (fileTooLarge(chosen.size)) {
      setFile(null);
      setFileKey((k) => k + 1);
      setErrors({ file: 'errorFileTooLarge' });
      return;
    }
    setFile(chosen);
    setErrors(chosen.size === 0 ? { file: 'errorFileEmpty' } : {});
  };

  /** Validates the form; the request, or null with the errors shown. */
  const build = async (): Promise<ImportRequest | null> => {
    const next: FieldErrors = {};
    if (effectiveMode === 'file') {
      if (file === null) next.file = 'errorFileRequired';
      else if (fileTooLarge(file.size)) next.file = 'errorFileTooLarge';
      else if (file.size === 0) next.file = 'errorFileEmpty';
    } else {
      if (!urlIsValid(url.trim())) next.url = 'errorUrl';
      if (token === '' ? info.tokenRequired : !tokenIsValid(token)) next.token = token === '' ? 'errorTokenRequired' : 'errorToken';
    }
    setErrors(next);
    if (next.file !== undefined || next.url !== undefined || next.token !== undefined) return null;
    if (effectiveMode === 'file' && file !== null) return { source: sourceId, kind: 'file', file: await readText(file) };
    return { source: sourceId, kind: 'url', url: url.trim(), token: token === '' ? null : token };
  };

  const run = async (applying: boolean): Promise<void> => {
    if (busy !== null || running.current) return;
    running.current = true;
    setFailure(null);
    setNotice('');
    let request: ImportRequest | null;
    try {
      request = await build();
    } catch (error) {
      running.current = false;
      setFailure(failureOf(error, false));
      return;
    }
    if (request === null) {
      running.current = false;
      return;
    }
    const abort = new AbortController();
    controller.current = abort;
    setBusy(applying ? 'apply' : 'read');
    // the token has left the form state: it is cleared before the answer, whatever the answer is
    setToken('');
    const key = applying ? action.key() : '';
    try {
      if (applying) {
        const done = await source.apply(request, key, abort.signal);
        action.settle();
        setResult(done);
        setPreview(null);
        setNotice(t('announceDone'));
      } else {
        const got = await source.dryRun(request, abort.signal);
        setPreview(got);
        setResult(null);
        setNotice(t('announcePreview'));
      }
    } catch (error) {
      if (isAbort(error) || abort.signal.aborted) return;
      if (applying) action.settle(error);
      setFailure(failureOf(error, applying));
    } finally {
      running.current = false;
      if (controller.current === abort) controller.current = null;
      if (!abort.signal.aborted) setBusy(null);
    }
  };

  const onRead = (event: FormEvent): void => {
    event.preventDefault();
    void run(false);
  };

  const restart = (): void => {
    setFile(null);
    setFileKey((k) => k + 1);
    setUrl('');
    setToken('');
    setErrors({});
    resetOutcome();
  };

  const tokenHint = info.tokenRequired ? t('hintTokenRequired') : t('hintTokenOptional');
  const locked = busy !== null;
  const mayApply = preview !== null && preview.mapped.length > 0 && result === null;

  return (
    <div className="imports-page">
      <p role="status" className="dz-sr-only">{notice}</p>
      <form className="imports-form" onSubmit={onRead} noValidate aria-labelledby="imports-title">
        <h1 id="imports-title" className="imports-title">{t('title')}</h1>
        <p className="imports-intro">{t('intro')}</p>
        <div role="radiogroup" aria-label={t('sourceLabel')} className="imports-sources">
          {SOURCES.map((s) => (
            <label key={s.id} className={`imports-source${s.id === sourceId ? ' imports-source-on' : ''}`}>
              <input type="radio" className="dz-sr-only" name="imports-source" value={s.id} checked={s.id === sourceId} disabled={locked} onChange={() => { pickSource(s.id); }} />
              {SOURCE_ICON[s.id]}
              <span className="imports-source-name">{t(SOURCE_TEXT[s.id].name)}</span>
              <span className="imports-source-how">{t(SOURCE_TEXT[s.id].how)}</span>
            </label>
          ))}
        </div>

        {info.urlAllowed ? (
          <Segmented<Mode> label={t('modeLabel')} value={effectiveMode} onChange={pickMode} options={[{ value: 'url', label: t('modeUrl'), disabled: locked }, { value: 'file', label: t('modeFile'), disabled: locked }]} />
        ) : (
          <p className="imports-quiet">{t('fileOnly')}</p>
        )}

        {effectiveMode === 'file' ? (
          <Field label={t('fieldFile')} hint={file === null ? t('hintFile') : `${t('hintFile')} ${t('fileChosen', { name: file.name })}`} error={errors.file === undefined ? undefined : t(errors.file)} required>
            {(c) => <Input {...c} key={fileKey} type="file" accept=".json,application/json" disabled={locked} onChange={pickFile} />}
          </Field>
        ) : (
          <>
            <Field label={t('fieldUrl', { source: sourceName })} hint={t('hintUrl')} error={errors.url === undefined ? undefined : t(errors.url)} required>
              {(c) => <Input {...c} type="url" inputMode="url" autoComplete="off" spellCheck={false} disabled={locked} value={url} onChange={(e) => { setUrl(e.target.value); resetOutcome(); }} />}
            </Field>
            <Field label={t('fieldToken')} hint={tokenHint} error={errors.token === undefined ? undefined : t(errors.token)} required={info.tokenRequired}>
              {(c) => <Input {...c} {...NO_MANAGER} name="imp-part-b" type="password" autoComplete="new-password" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={locked} value={token} onChange={(e) => { setToken(e.target.value); }} />}
            </Field>
          </>
        )}

        {failure !== null && (
          <Banner tone="problem" icon={<Warning size={20} />} title={t(failure.key, { seconds: failure.seconds ?? 0 })} announce="assertive" />
        )}
        <Button type="submit" variant="primary" className="imports-submit" disabled={locked}>{busy === 'read' ? t('reading') : t('read')}</Button>
      </form>

      <div className="imports-side">
        {busy !== null && <p role="status" aria-busy="true" className="imports-quiet">{t('loading')}</p>}
        {busy === null && preview === null && result === null && <p className="imports-quiet">{t('previewHint')}</p>}
        {preview !== null && <Preview t={t} preview={preview} sourceName={sourceName} />}
        {result !== null && <Result t={t} result={result} />}
        {/* Q3: the apply row is the last child of the side column and sits at its bottom (imports.css, margin-top: auto) */}
        {mayApply && (
          <div className="imports-apply">
            <span className="imports-note">{effectiveMode === 'url' ? `${t('applyNote')} ${t('applyUrlNote')}` : t('applyNote')}</span>
            <Button variant="primary" className="imports-submit" disabled={locked} onClick={() => { void run(true); }}>{busy === 'apply' ? t('applying') : t('apply')}</Button>
          </div>
        )}
        {result !== null && <Button variant="secondary" className="imports-submit" onClick={restart}>{t('again')}</Button>}
      </div>
    </div>
  );
}

export default function ImportsPage() {
  const api = useApi();
  const [source, setSource] = useState<ImportsSource | null>(null);
  useEffect(() => {
    let alive = true;
    if (import.meta.env.DEV && import.meta.env.MODE === 'demo') void import('./fake').then((m) => { if (alive) setSource(m.createFakeImportsSource()); });
    else setSource(createHttpImportsSource(api));
    return () => { alive = false; };
  }, [api]);
  return source === null ? null : <ImportsView source={source} />;
}
