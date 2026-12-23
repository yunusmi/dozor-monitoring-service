import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Input } from '@dozor/ui/input';
import { CheckCircle } from '@phosphor-icons/react/dist/ssr/CheckCircle';
import { Circle } from '@phosphor-icons/react/dist/ssr/Circle';
import { CircleNotch } from '@phosphor-icons/react/dist/ssr/CircleNotch';
import { Play } from '@phosphor-icons/react/dist/ssr/Play';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { useEffect, useRef, useState, type ClipboardEvent, type ReactNode } from 'react';
import { isAbort, useApi } from '../../app/public';
import { MAX_SERVICES_AT_ONCE } from './contract';
import { messages, type OnboardingT } from './messages';
import { useFocusOnMount } from './focus';
import { keyMayRenew, outcomeOf } from './outcome';
import { createProbeLane, RATE_LIMIT_WAIT_MS } from './probeLane';
import { currentVerdict, nameFromUrl, parseAddress, rowProblem, savableRows, splitPasted, type RowProblem, type RowResult, type ServiceRow } from './rules';
import type { OnboardingSource } from './source';


const problemText = (t: OnboardingT, p: RowProblem): string =>
  p === 'https' ? t('rowNeedHttps') : p === 'internal' ? t('rowInternal') : p === 'name' ? t('rowBadName') : p === 'duplicate' ? t('rowDuplicate') : t('rowBadUrl');

const withoutId = (set: ReadonlySet<number>, id: number): ReadonlySet<number> => {
  const next = new Set(set);
  next.delete(id);
  return next;
};

interface Saved {
  /** The path the check was planned for: a retry attaches THIS check to the saved service, never one for a path typed later. */
  readonly serviceId: string;
  readonly path: string;
  readonly checked: boolean;
}

/** The http answer of a saved service (its first real http probe): shown in the row, it never undoes the save. */
type HttpAnswer =
  | { readonly state: 'checking' }
  | { readonly state: 'done'; readonly ok: boolean; readonly status: number | null; readonly latencyMs: number | null }
  | { readonly state: 'unknown' };

const msOf = (latencyMs: number): number => Math.round(latencyMs);

function httpText(t: OnboardingT, a: HttpAnswer): string {
  if (a.state === 'checking') return t('httpChecking');
  if (a.state === 'unknown') return t('httpUnknown');
  if (a.status === null) return t('httpNoAnswer');
  return a.latencyMs === null ? t('httpStatus', { status: a.status }) : t('httpStatusTime', { status: a.status, ms: msOf(a.latencyMs) });
}

/** Runs `job` over `items` one after another (the API runs one test per caller and company at a time). */
async function oneByOne<T>(items: readonly T[], job: (item: T) => Promise<void>): Promise<void> {
  for (const item of items) await job(item);
}

/** O3: the quick list of http addresses. Next is blocked until one address answers; an address that does not answer is not saved. */
export function ServicesStep({
  source,
  productionId,
  onDone,
  onSkip,
  rateLimitWaitMs = RATE_LIMIT_WAIT_MS,
}: {
  source: OnboardingSource;
  /** null: the company has no production environment (nothing to check or save). */
  productionId: string | null;
  onDone: () => void;
  onSkip: () => void;
  /** The wait after a 429 of a probe before it is asked again (tests make it short). */
  rateLimitWaitMs?: number;
}) {
  const t = messages.useT();
  const heading = useFocusOnMount<HTMLHeadingElement>();
  const api = useApi();
  const nextId = useRef(1);
  const fresh = (name = '', url = ''): ServiceRow => ({ id: nextId.current++, name, url });
  const [rows, setRows] = useState<readonly ServiceRow[]>(() => [fresh()]);
  const [results, setResults] = useState<ReadonlyMap<number, RowResult>>(new Map());
  const [saved, setSaved] = useState<ReadonlyMap<number, Saved>>(new Map());
  const [http, setHttp] = useState<ReadonlyMap<number, HttpAnswer>>(new Map());
  const [rowErrors, setRowErrors] = useState<ReadonlyMap<number, string>>(new Map());
  // rows whose createService ended unknown: the service may exist, so the row stays as it was until a retry with the same key settles it
  const [unsure, setUnsure] = useState<ReadonlySet<number>>(new Set());
  // rows whose service is saved but whose check was refused (403): asking again would be refused again, so they are not saved again,
  // offer no retry and do not hold the way on; the banner and the row say what is missing
  const [refused, setRefused] = useState<ReadonlySet<number>>(new Set());
  const [saving, setSaving] = useState(false);
  // the summary shown when the running save began (null: no save runs)
  const [heldSummary, setHeldSummary] = useState<string | null>(null);
  const [skipAsked, setSkipAsked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const aborter = useRef(new AbortController());
  // every probe of the step goes through one lane: the tcp ones of "check all" and the http ones after the save never overlap
  const [lane] = useState(() => createProbeLane(rateLimitWaitMs));
  // one Idempotency-Key per (row, content): a retry after an unknown outcome repeats the same request, an edit is a new one
  const keys = useRef(new Map<string, string>());
  const keyFor = (scope: string): string => {
    let key = keys.current.get(scope);
    if (key === undefined) {
      key = api.newIdempotencyKey();
      keys.current.set(scope, key);
    }
    return key;
  };

  useEffect(() => {
    // made here, not at the first render: StrictMode runs the effect twice and the first cleanup must not abort the live controller
    const controller = new AbortController();
    aborter.current = controller;
    return () => { controller.abort(); };
  }, []);

  const setResult = (id: number, result: RowResult): void => {
    setResults((cur) => new Map(cur).set(id, result));
  };

  const probeRow = async (row: ServiceRow): Promise<void> => {
    const address = parseAddress(row.url);
    if (!address.ok || productionId === null) return;
    const forUrl = row.url.trim();
    setResult(row.id, { verdict: 'checking', latencyMs: null, forUrl });
    try {
      const signal = aborter.current.signal;
      const env = productionId;
      const answer = await lane.run(() => source.probe({ kind: 'tcp', config: { host: address.value.host, port: address.value.port }, env_id: env, run_from: 'fra' }, signal), signal);
      setResult(row.id, { verdict: answer.ok ? 'ok' : 'down', latencyMs: answer.latencyMs, forUrl });
    } catch (e) {
      if (!isAbort(e)) setResult(row.id, { verdict: 'unknown', latencyMs: null, forUrl });
    }
  };

  const checkAll = async (): Promise<void> => {
    setTouched(true);
    await oneByOne(rows.filter((r) => saved.get(r.id) === undefined && rowProblem(r, rows) === null), probeRow);
  };

  // the http probe of a saved service: the server joins the path to the service's own address (T-201 needs service_id for http)
  const probeHttp = async ({ rowId, entry }: { rowId: number; entry: Saved }): Promise<void> => {
    if (productionId === null) return;
    setHttp((cur) => new Map(cur).set(rowId, { state: 'checking' }));
    let answer: HttpAnswer;
    try {
      const signal = aborter.current.signal;
      const env = productionId;
      const a = await lane.run(
        () => source.probe({ kind: 'http', config: { method: 'GET', path: entry.path, expect: { status: '2xx' } }, env_id: env, run_from: 'fra', service_id: entry.serviceId }, signal),
        signal,
      );
      answer = { state: 'done', ok: a.ok, status: a.status, latencyMs: a.latencyMs };
    } catch (e) {
      if (isAbort(e)) return;
      answer = { state: 'unknown' };
    }
    setHttp((cur) => new Map(cur).set(rowId, answer));
  };

  const update = (id: number, patch: Partial<Pick<ServiceRow, 'name' | 'url'>>): void => {
    setRows((cur) => cur.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  };

  const addRow = (): void => {
    setRows((cur) => (cur.length >= MAX_SERVICES_AT_ONCE ? cur : [...cur, fresh()]));
  };

  const removeRow = (id: number): void => {
    setRows((cur) => (cur.length <= 1 ? [fresh()] : cur.filter((r) => r.id !== id)));
  };

  // pasting several lines into an address field fills one row per line
  const paste = (row: ServiceRow, event: ClipboardEvent<HTMLInputElement>): void => {
    const lines = splitPasted(event.clipboardData.getData('text'));
    if (lines.length < 2) return;
    event.preventDefault();
    setRows((cur) => {
      const made = lines.map((url, i) => (i === 0 ? { ...row, url, name: row.name.trim() === '' ? nameFromUrl(url) : row.name } : fresh(nameFromUrl(url), url)));
      const at = cur.findIndex((r) => r.id === row.id);
      return [...cur.slice(0, at), ...made, ...cur.slice(at + 1)].slice(0, MAX_SERVICES_AT_ONCE);
    });
  };

  const ready = savableRows(rows, results).filter((r) => saved.get(r.id)?.checked !== true && !refused.has(r.id));
  const pending = rows.filter((r) => saved.get(r.id)?.checked !== true);
  const doneCount = rows.filter((r) => saved.get(r.id)?.checked === true).length;
  // every saved service, with its check or without one
  const savedCount = rows.filter((r) => saved.get(r.id) !== undefined).length;
  const okCount = savableRows(rows, results).length;
  const checking = rows.some((r) => currentVerdict(r, results.get(r.id)).verdict === 'checking');
  const asked = rows.some((r) => currentVerdict(r, results.get(r.id)).verdict !== 'idle');
  // The one live summary of the saved rows (they have no live region each): said when the save ends and once more when every http
  // answer is in, never per row. While a save runs the text it had is held, so nothing is announced meanwhile.
  const savedAnswers = rows.filter((r) => saved.get(r.id)?.checked === true).map((r) => http.get(r.id));
  const httpPending = savedAnswers.some((a) => a === undefined || a.state === 'checking');
  const httpOk = savedAnswers.filter((a) => a?.state === 'done' && a.ok).length;
  let summary = asked ? `${t('checkSummary', { ok: okCount, total: pending.length + doneCount })} ${t('onlyOkSaved')}` : t('otherSources');
  if (savedCount > 0) {
    if (doneCount === 0) summary = t('savedSummaryNoChecks', { count: savedCount });
    else if (httpPending) summary = t('savedSummaryChecking', { count: savedCount });
    else summary = t('savedSummary', { count: savedCount, ok: httpOk, checked: doneCount });
  }

  const saveAll = async (): Promise<void> => {
    if (productionId === null || saving) return;
    setSaving(true);
    setHeldSummary(summary);
    setError(null);
    const errors = new Map<number, string>();
    const checkedNow: { rowId: number; entry: Saved }[] = [];
    // a service itself was not saved: the banner says that services are missing; otherwise it counts the saved services without a check
    let serviceFailed = false;
    let checksFailed = 0;
    let serviceForbidden = false;
    // rows whose service was saved but whose check the server refused for lack of rights: the service stays, the text says so
    const refusedNow: number[] = [];
    for (const row of ready) {
      const address = parseAddress(row.url);
      if (!address.ok) continue;
      const name = row.name.trim();
      let creating = false;
      try {
        let entry = saved.get(row.id);
        if (entry === undefined) {
          creating = true;
          const made = await source.createService(
            { name, type: 'http', envs: [{ env_id: productionId, base_url: address.value.baseUrl, enabled: true }] },
            keyFor(`service|${row.id}|${name}|${address.value.baseUrl}`),
          );
          creating = false;
          setUnsure((cur) => withoutId(cur, row.id));
          entry = { serviceId: made.id, path: address.value.path, checked: false };
          const current = entry;
          setSaved((cur) => new Map(cur).set(row.id, current));
        }
        await source.createCheck(
          entry.serviceId,
          { kind: 'http', config: { method: 'GET', path: entry.path, expect: { status: '2xx' } }, run_from: ['fra', 'hel'], min_locations: 1 },
          keyFor(`check|${row.id}|${entry.serviceId}|${entry.path}`),
        );
        const done: Saved = { ...entry, checked: true };
        setSaved((cur) => new Map(cur).set(row.id, done));
        checkedNow.push({ rowId: row.id, entry: done });
      } catch (e) {
        const outcome = outcomeOf(e);
        if (creating) {
          serviceFailed = true;
          // unknown: keep the row locked; a definite answer settles it
          setUnsure((cur) => (outcome === 'maybe' ? new Set(cur).add(row.id) : withoutId(cur, row.id)));
          errors.set(row.id, outcome === 'conflict' ? t('saveConflict') : t('saveFailedRow'));
          if (outcome === 'forbidden') serviceForbidden = true;
        } else if (outcome === 'forbidden') {
          refusedNow.push(row.id);
        } else {
          checksFailed += 1;
        }
        // a definite refusal ends that attempt: the next one is a new action
        if (keyMayRenew(e)) for (const k of [...keys.current.keys()]) if (k.includes(`|${row.id}|`)) keys.current.delete(k);
      }
    }
    setRowErrors(errors);
    if (refusedNow.length > 0) setRefused((cur) => new Set([...cur, ...refusedNow]));
    setSaving(false);
    setHeldSummary(null);
    if (serviceForbidden) setError(t('saveForbidden'));
    else if (refusedNow.length > 0) setError(t(refusedNow.length === 1 ? 'checkForbiddenOne' : 'checkForbiddenMany'));
    else if (serviceFailed) setError(t('saveFailed'));
    // every service is saved and only checks are missing: "part of the services was not saved" would not be true
    else if (checksFailed > 0) setError(t(checksFailed === 1 ? 'saveCheckFailedOne' : 'saveCheckFailedMany'));
    // the step stays: the rows now show the http status and time of each saved service, and "Next" goes on
    await oneByOne(checkedNow, probeHttp);
  };

  // saveAll retries every row that waits, not one: the label says so
  const retryButton = <Button variant="ghost" type="button" onClick={() => { void saveAll(); }}>{t('retryRow')}</Button>;

  // Skip must not silently leave a service without its check (or one whose creation is unknown): the first press warns, the second leaves
  // (a refused check is not asked about again: the banner already said the service stays without it)
  const unfinished = rows.some((r) => (saved.get(r.id) !== undefined && saved.get(r.id)?.checked !== true && !refused.has(r.id)) || unsure.has(r.id));
  const skip = (): void => {
    if (unfinished && !skipAsked) {
      setSkipAsked(true);
      return;
    }
    onSkip();
  };

  const verdictCell = (row: ServiceRow): ReactNode => {
    const entry = saved.get(row.id);
    if (entry?.checked === true) {
      const answer = http.get(row.id);
      const bad = answer !== undefined && (answer.state === 'unknown' || (answer.state === 'done' && !answer.ok));
      // not a live region of its own: N saved rows would make 2N announcements; the one summary below the table speaks for them
      return (
        <span className={bad ? 'ob-res ob-res-bad' : 'ob-res'}>
          {answer?.state === 'checking' ? <CircleNotch size={16} aria-hidden="true" className="ob-spin" /> : bad ? <Warning size={16} aria-hidden="true" /> : <CheckCircle size={16} aria-hidden="true" />}
          <span>{answer === undefined ? t('savedRow') : t('savedHttp', { answer: httpText(t, answer) })}</span>
        </span>
      );
    }
    if (entry !== undefined) {
      // The service exists but its check does not: the row is frozen and only the check is retried (not after a 403). No live region of
      // its own: the banner speaks for these rows.
      if (refused.has(row.id)) {
        return <span className="ob-res ob-res-bad"><Warning size={16} aria-hidden="true" />{t('checkForbiddenRow')}</span>;
      }
      return saving ? (
        <span className="ob-res"><CircleNotch size={16} aria-hidden="true" className="ob-spin" />{t('saving')}</span>
      ) : (
        <span className="ob-res ob-res-bad">
          <span><Warning size={16} aria-hidden="true" />{t('checkNotSaved')}</span>
          {retryButton}
        </span>
      );
    }
    const r = currentVerdict(row, results.get(row.id));
    const problem = rowProblem(row, rows);
    if (problem !== null && problem !== 'empty' && (touched || r.verdict !== 'idle' || row.url.trim() !== '')) {
      // a problem with the address or the name is the accent: it is the only thing the person must fix
      return <span className="ob-res ob-res-bad" role="status"><Warning size={16} aria-hidden="true" />{problemText(t, problem)}</span>;
    }
    const failedSave = rowErrors.get(row.id);
    if (failedSave !== undefined) {
      // no live region of its own: the banner of the failed save speaks for these rows (one announcement, not one per row)
      return (
        <span className="ob-res ob-res-bad">
          <span><Warning size={16} aria-hidden="true" />{failedSave}</span>
          {unsure.has(row.id) && !saving && retryButton}
        </span>
      );
    }
    switch (r.verdict) {
      case 'checking': return <span className="ob-res" role="status"><CircleNotch size={16} aria-hidden="true" className="ob-spin" />{t('answerChecking')}</span>;
      case 'ok': return <span className="ob-res"><CheckCircle size={16} aria-hidden="true" />{r.latencyMs === null ? t('answerOkNoTime') : t('answerOk', { ms: Math.round(r.latencyMs) })}</span>;
      case 'down': return <span className="ob-res ob-res-bad" role="status"><Warning size={16} aria-hidden="true" />{t('answerDown')}</span>;
      case 'unknown': return <span className="ob-res ob-res-bad" role="status"><Warning size={16} aria-hidden="true" />{t('answerUnknown')}</span>;
      default: return <span className="ob-res dz-text-muted"><Circle size={16} aria-hidden="true" />{t('answerIdle')}</span>;
    }
  };

  const sslCell = (row: ServiceRow): string => {
    const a = parseAddress(row.url);
    return a.ok ? t('sslHttps') : t('sslNone');
  };

  return (
    <section className="ob-step" aria-busy={saving}>
      <header className="ob-head">
        <h1 className="ob-h1" tabIndex={-1} ref={heading}>{t('servicesTitle')}</h1>
        <p className="ob-lead dz-text-muted">{t('servicesText')}</p>
      </header>
      {productionId === null && <Banner tone="problem" announce="assertive" title={t('noEnv')} />}
      <div className="ob-table" role="group" aria-label={t('servicesTitle')}>
        <div className="ob-row ob-row-head dz-text-muted" aria-hidden="true">
          <span>{t('colService')}</span><span>{t('colUrl')}</span><span>{t('colAnswer')}</span><span>{t('colSsl')}</span><span />
        </div>
        {rows.map((row, i) => {
          const locked = saved.get(row.id) !== undefined || unsure.has(row.id);
          const shown = touched || row.url.trim() !== '';
          const problem = shown ? rowProblem(row, rows) : null;
          return (
            <div className="ob-row" key={row.id}>
              <Input
                aria-label={t('rowName', { n: i + 1 })}
                value={row.name}
                disabled={locked || saving}
                maxLength={120}
                aria-invalid={problem === 'name' || problem === 'duplicate' ? true : undefined}
                onChange={(e) => { update(row.id, { name: e.target.value }); }}
              />
              <Input
                className="ob-mono"
                aria-label={t('rowUrl', { n: i + 1 })}
                value={row.url}
                disabled={locked || saving}
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                placeholder="https://"
                aria-invalid={problem === 'url' || problem === 'https' || problem === 'internal' ? true : undefined}
                onChange={(e) => { update(row.id, { url: e.target.value, ...(row.name.trim() === '' ? { name: nameFromUrl(e.target.value) } : {}) }); }}
                onPaste={(e) => { paste(row, e); }}
              />
              {verdictCell(row)}
              <span className="ob-ssl dz-text-muted">{sslCell(row)}</span>
              <button type="button" className="ob-icon-btn" aria-label={t('rowRemove', { n: i + 1 })} disabled={locked || saving} onClick={() => { removeRow(row.id); }}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          );
        })}
      </div>
      <div className="ob-add">
        <Button variant="ghost" type="button" disabled={rows.length >= MAX_SERVICES_AT_ONCE || saving} onClick={addRow}>{t('addRow')}</Button>
        <span className="dz-text-muted">{rows.length >= MAX_SERVICES_AT_ONCE ? t('tooManyRows', { max: MAX_SERVICES_AT_ONCE }) : t('pasteHint')}</span>
      </div>
      {[...http.values()].some((a) => a.state === 'done' && !a.ok) && <p className="ob-note dz-text-muted">{t('httpBadNote')}</p>}
      {error !== null && <Banner tone="problem" announce="assertive" title={error} />}
      {skipAsked && unfinished && <Banner tone="problem" announce="assertive" title={t('skipUnfinished')} />}
      <div className="ob-actions">
        <span className="ob-hint dz-text-muted" role="status">{heldSummary ?? summary}</span>
        <Button type="button" variant="ghost" disabled={saving} onClick={skip}>{t(skipAsked && unfinished ? 'skipAnyway' : 'skip')}</Button>
        <Button type="button" variant="secondary" disabled={saving || checking || productionId === null || rows.every((r) => rowProblem(r, rows) !== null)} onClick={() => { void checkAll(); }}>
          <Play size={14} aria-hidden="true" />{t('checkAll')}
        </Button>
        <Button
          type="button"
          variant="primary"
          loading={saving}
          disabled={ready.length === 0 && savedCount === 0}
          {...(ready.length === 0 && savedCount === 0 ? { 'aria-describedby': 'ob-need-one' } : {})}
          onClick={() => { if (ready.length === 0) onDone(); else void saveAll(); }}
        >
          {/* a saved service whose check was refused is not offered for adding again: once nothing waits, the way on is "Дальше" */}
          {ready.length === 0 && savedCount > 0 ? t('next') : t('addServices', { count: ready.length + doneCount })}
        </Button>
      </div>
      {ready.length === 0 && savedCount === 0 && <p id="ob-need-one" className="ob-note dz-text-muted">{t('needOne')}</p>}
    </section>
  );
}
