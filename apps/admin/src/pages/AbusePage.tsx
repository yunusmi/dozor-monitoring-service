import { ArrowClockwise } from '@phosphor-icons/react/dist/ssr/ArrowClockwise';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Table, Td, Th } from '@dozor/ui/table';
import { errorCode, useCompanies, useLimits, useFlagChange, useOpenFlags, useSignups, type FlagChange } from '../api/queries';
import type { SignupFlag, SignupSignal, SignupThresholds, StoredFlag } from '../api/types';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18n';
import { Select } from '@dozor/ui/select';
import { Loading, QueryError } from './QueryError';

const flagKey = (org: string, flag: SignupFlag): string => `${org}/${flag}`;

/**
 * What a refused change means to the operator. A failure without an answer may still have been applied, and every outcome reads the
 * lists again (useFlagChange). Of the two 409s only "set" + `invalid_state` is final (the flag was cleared by another operator and stays
 * theirs); every other 409 says the state changed and the change may be repeated after a look at the fresh lists.
 */
const CHANGE_ERROR: Readonly<Record<ReturnType<typeof errorCode>, MessageKey>> = {
  invalid_state: 'abuse.error.conflict',
  conflict: 'abuse.error.conflict',
  not_found: 'abuse.error.not_found',
  unavailable: 'abuse.error.unavailable',
  rate_limited: 'common.error.rate_limited',
  invalid_request: 'abuse.error.invalid_request',
  invalid_response: 'abuse.error.unavailable',
  unauthenticated: 'common.error.unauthenticated',
};

export function changeErrorKey(action: FlagChange['action'], error: unknown): MessageKey {
  const code = errorCode(error);
  if (action === 'set' && code === 'invalid_state') return 'abuse.error.invalid_state';
  return CHANGE_ERROR[code];
}

function Org({ id, company }: { id: string; company?: SignupSignal | StoredFlag }) {
  if (company?.name) return <div title={id}>{company.name}<div className="adm-muted adm-small">{company.slug}</div></div>;
  return <code className="adm-mono">{id}</code>;
}

function OpenFlagsSection({ onClear }: { onClear: (flag: StoredFlag) => void }) {
  const { t, dateTime } = useI18n();
  const query = useOpenFlags();
  const data = query.data;
  return (
    <section aria-labelledby="adm-open-flags" className="adm-section">
      <h2 id="adm-open-flags" className="adm-subtitle">
        {t('abuse.open.title')}
      </h2>
      {query.isError && <QueryError error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending && <Loading />}
      {data !== undefined && !query.isError && (
        <>
          {data.truncated && <Banner icon={<WarningCircle size={18} />} title={t('abuse.open.truncated')} />}
          {data.items.length === 0 ? (
            <p className="adm-muted">{t('abuse.open.empty')}</p>
          ) : (
            <Table caption={t('abuse.open.caption')}>
              <thead>
                <tr>
                  <Th>{t('abuse.col.company')}</Th>
                  <Th>{t('abuse.col.flag')}</Th>
                  <Th>{t('abuse.col.opened')}</Th>
                  <Th>
                    <span className="dz-sr-only">{t('abuse.col.actions')}</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <tr key={flagKey(item.orgId, item.flag)}>
                    <Td>
                      <Org id={item.orgId} company={item} />
                    </Td>
                    <Td>
                      <span className="adm-flag">{t(`companies.flag.${item.flag}`)}</span>
                    </Td>
                    <Td>{item.createdAt === null ? t('common.none') : dateTime(item.createdAt)}</Td>
                    <Td>
                      <Button
                        variant="ghost"
                        aria-label={t('abuse.clear.aria', { flag: t(`flag.short.${item.flag}`), org: item.name ?? item.orgId })}
                        onClick={() => {
                          onClear(item);
                        }}
                      >
                        {t('abuse.clear')}
                      </Button>
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </>
      )}
    </section>
  );
}

function ThresholdsLine({ thresholds }: { thresholds: SignupThresholds }) {
  const { t } = useI18n();
  const n = (value: number | null): string => (value === null ? t('common.none') : String(value));
  return (
    <p className="adm-muted adm-small">
      {t('abuse.thresholds', {
        address: n(thresholds.companiesPerAddress),
        lookback: n(thresholds.lookbackDays),
        checks: n(thresholds.checksInFirstWindow),
        hours: n(thresholds.firstWindowHours),
        refused: n(thresholds.refusedTargets),
      })}
    </p>
  );
}

function SignupRow({ row, open, onMark }: { row: SignupSignal; open: ReadonlySet<string>; onMark: (org: SignupSignal, flag: SignupFlag) => void }) {
  const { t, number, dateTime } = useI18n();
  const n = (value: number | null): string => (value === null ? t('common.none') : number(value));
  return (
    <tr>
      <Td>
        <Org id={row.orgId} company={row} />
      </Td>
      <Td>{row.createdAt === null ? t('common.none') : dateTime(row.createdAt)}</Td>
      <Td numeric>{row.addressKnown === false ? t('abuse.addressUnknown') : n(row.companiesFromAddress)}</Td>
      <Td numeric>{n(row.checksInFirstWindow)}</Td>
      <Td numeric>{row.refusedTargets === null ? t('abuse.notCounted') : number(row.refusedTargets)}</Td>
      <Td>
        {row.flags.length === 0 && !row.flagsUnreadable ? (
          <span className="adm-state">{t('abuse.signals.none')}</span>
        ) : (
          <span className="adm-flag">
            {row.flags.map((f) => (
              <span key={f}>{t(`companies.flag.${f}`)}</span>
            ))}
            {/* The panel's own warning, not a flag of the server: shown, never offered as an action. */}
            {row.flagsUnreadable && !row.flags.includes('signals_invalid') && <span>{t('companies.flag.signals_invalid')}</span>}
          </span>
        )}
      </Td>
      <Td>
        <div className="adm-actions">
          {row.flags.map((f) =>
            open.has(flagKey(row.orgId, f)) ? (
              <span key={f} className="adm-muted adm-small">
                {t('abuse.marked', { flag: t(`flag.short.${f}`) })}
              </span>
            ) : (
              <Button
                key={f}
                variant="ghost"
                aria-label={t('abuse.mark.aria', { flag: t(`flag.short.${f}`), org: row.name ?? row.orgId })}
                onClick={() => {
                  onMark(row, f);
                }}
              >
                {t('abuse.mark', { flag: t(`flag.short.${f}`) })}
              </Button>
            ),
          )}
        </div>
      </Td>
    </tr>
  );
}

function SignupsSection({ open, onMark }: { open: ReadonlySet<string>; onMark: (org: SignupSignal, flag: SignupFlag) => void }) {
  const { t } = useI18n();
  const query = useSignups();
  const pages = query.data?.pages;
  const first = pages?.[0];
  const seen = new Set<string>();
  const rows: SignupSignal[] = [];
  for (const row of (pages ?? []).flatMap((page) => page.items)) {
    if (seen.has(row.orgId)) continue;
    seen.add(row.orgId);
    rows.push(row);
  }
  const hours = first?.thresholds.firstWindowHours ?? null;
  return (
    <section aria-labelledby="adm-signups" className="adm-section">
      <h2 id="adm-signups" className="adm-subtitle">
        {t('abuse.signups.title')}
      </h2>
      {query.isError && <QueryError error={query.error} onRetry={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())} />}
      {query.isPending && <Loading />}
      {first !== undefined && (
        <>
          <ThresholdsLine thresholds={first.thresholds} />
          {rows.length === 0 ? (
            <p className="adm-muted">{t('abuse.signups.empty')}</p>
          ) : (
            <Table caption={t('abuse.signups.caption')}>
              <thead>
                <tr>
                  <Th>{t('abuse.col.company')}</Th>
                  <Th>{t('abuse.col.created')}</Th>
                  <Th numeric>{t('abuse.col.fromAddress')}</Th>
                  <Th numeric>{hours === null ? t('abuse.col.firstChecksAny') : t('abuse.col.firstChecks', { hours })}</Th>
                  <Th numeric>{t('abuse.col.refused')}</Th>
                  <Th>{t('abuse.col.signals')}</Th>
                  <Th>
                    <span className="dz-sr-only">{t('abuse.col.actions')}</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <SignupRow key={row.orgId} row={row} open={open} onMark={onMark} />
                ))}
              </tbody>
            </Table>
          )}
          {query.hasNextPage && (
            <div>
              <Button loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
                {t('common.more')}
              </Button>
            </div>
          )}
          <p className="adm-muted adm-small">{t('abuse.signups.note')}</p>
        </>
      )}
    </section>
  );
}

type Confirmation = FlagChange & { company: SignupSignal | StoredFlag };

function ConfirmChange({ change, mutation, onClose }: { change: Confirmation | null; mutation: ReturnType<typeof useFlagChange>; onClose: () => void }) {
  const { t } = useI18n();
  // `isPending` comes with the next render; two clicks in one frame would both pass it. The ref holds at once. It is released only when
  // the change settles (http.ts has a time limit, so it always does): while it is in flight the dialog cannot be closed (Cancel and
  // Escape are off) and no new confirmation can reset the mutation, so a second request for the same flag cannot start.
  const busy = useRef(false);
  const pending = mutation.isPending;
  const close = (): void => {
    if (busy.current || pending) return;
    onClose();
  };
  const confirm = (): void => {
    if (change === null || busy.current || mutation.isPending) return;
    busy.current = true;
    mutation.mutate({ action: change.action, target: change.target }, {
      onSuccess: onClose,
      onSettled: () => {
        busy.current = false;
      },
    });
  };
  const isSet = change?.action === 'set';
  return (
    <Dialog
      open={change !== null}
      onClose={close}
      role="alertdialog"
      dismissOnBackdrop={false}
      title={t(isSet ? 'abuse.confirm.setTitle' : 'abuse.confirm.clearTitle')}
      actions={
        <>
          <Button variant="ghost" disabled={pending} onClick={close}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" loading={pending} onClick={confirm}>
            {t(isSet ? 'abuse.confirm.set' : 'abuse.confirm.clear')}
          </Button>
        </>
      }
    >
      {change !== null && (
        <>
          <DialogText>
            {t(isSet ? 'abuse.confirm.setText' : 'abuse.confirm.clearText', { flag: t(`flag.short.${change.target.flag}`) })}
          </DialogText>
          <DialogText>
            <Org id={change.target.org} company={change.company} />
          </DialogText>
          <DialogText>{t('abuse.confirm.audit')}</DialogText>
          {mutation.isError && (
            <p role="alert" className="adm-error">
              {t(changeErrorKey(change.action, mutation.error))}
            </p>
          )}
        </>
      )}
    </Dialog>
  );
}

function CompanyLimits() {
  const { t } = useI18n();
  const [id, setId] = useState('');
  const companies = useCompanies('all');
  const choices = new Map(companies.data?.pages.flatMap((page) => page.companies.map((row) => [row.id, row] as const)));
  const selected = choices.has(id) ? id : '';
  const limits = useLimits(selected);
  const data = limits.data;
  return (
    <>
      {companies.isPending && <Loading />}
      {companies.isError && <QueryError error={companies.error} onRetry={() => void companies.refetch()} />}
      <Select aria-label={t('abuse.limits.pick')} value={selected} onChange={(e) => setId(e.target.value)}>
        <option value="">{t('abuse.limits.pick')}</option>
        {[...choices.values()].map(({ id: org, name, slug }) => <option key={org} value={org}>{name} ({slug})</option>)}
      </Select>
      {companies.hasNextPage && (
        <Button variant="ghost" loading={companies.isFetchingNextPage} onClick={() => void companies.fetchNextPage()}>{t('common.more')}</Button>
      )}
      {selected && limits.isPending && <Loading />}
      {limits.isError && <QueryError error={limits.error} onRetry={() => void limits.refetch()} />}
      {limits.isSuccess && data !== undefined && (
        <>
          <p>{t('abuse.limits.rule', { maximum: data.maximum, seconds: data.interval })}</p>
          <p>{data.used === null ? t('abuse.limits.unknown') : t('abuse.limits.used', { count: data.used })}</p>
          <p className="adm-muted">{t('abuse.limits.total', { count: data.total })}</p>
        </>
      )}
    </>
  );
}

/** "Абузы и лимиты": sign-up signals and the stored abuse flags (GET /signups, GET /abuse-flags, PUT/DELETE a flag). */
export function AbusePage() {
  const { t } = useI18n();
  const client = useQueryClient();
  const [change, setChange] = useState<Confirmation | null>(null);
  const mutation = useFlagChange();
  const flags = useOpenFlags();
  const open = new Set((flags.data?.items ?? []).map((item) => flagKey(item.orgId, item.flag)));
  const ask = (next: Confirmation): void => {
    // Never while a change is in flight: a reset would drop it from view and let the same request start again.
    if (mutation.isPending) return;
    // A new confirmation starts clean: no error of the previous one.
    mutation.reset();
    setChange(next);
  };
  const refreshing = useIsFetching({ queryKey: ['admin', 'flags'] }) + useIsFetching({ queryKey: ['admin', 'signups'] }) > 0;
  return (
    <>
      <div className="adm-head">
        <h1 className="adm-title">{t('abuse.title')}</h1>
        <Button
          className="adm-push"
          icon={<ArrowClockwise size={16} />}
          loading={refreshing}
          onClick={() => {
            void client.invalidateQueries({ queryKey: ['admin', 'limits'] });
            void client.invalidateQueries({ queryKey: ['admin', 'companies'] });
            void client.invalidateQueries({ queryKey: ['admin', 'flags'] });
            void client.invalidateQueries({ queryKey: ['admin', 'signups'] });
          }}
        >
          {t('common.refresh')}
        </Button>
      </div>
      <OpenFlagsSection
        onClear={(item) => {
          ask({ action: 'clear', company: item, target: { org: item.orgId, flag: item.flag } });
        }}
      />
      <SignupsSection
        open={open}
        onMark={(org, flag) => {
          ask({ action: 'set', company: org, target: { org: org.orgId, flag } });
        }}
      />
      <section aria-labelledby="adm-limits" className="adm-section">
        <h2 id="adm-limits" className="adm-subtitle">
          {t('abuse.limits.title')}
        </h2>
        <CompanyLimits />
      </section>
      <ConfirmChange
        change={change}
        mutation={mutation}
        onClose={() => {
          setChange(null);
        }}
      />
    </>
  );
}
