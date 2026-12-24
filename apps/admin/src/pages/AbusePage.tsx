import { ArrowClockwise } from '@phosphor-icons/react/dist/ssr/ArrowClockwise';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Dialog, DialogText } from '@dozor/ui/dialog';
import { Table, Td, Th } from '@dozor/ui/table';
import { errorCode, useFlagChange, useOpenFlags, useSignups, type FlagChange } from '../api/queries';
import type { SignupFlag, SignupSignal, SignupThresholds, StoredFlag } from '../api/types';
import type { MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18n';
import { NotAvailable } from './NotAvailable';
import { Loading, QueryError } from './QueryError';

const flagKey = (org: string, flag: SignupFlag): string => `${org}/${flag}`;

/** What a refused change means to the operator. A failure without an answer may still have been applied: the lists are read again. */
const CHANGE_ERROR: Readonly<Record<ReturnType<typeof errorCode>, MessageKey>> = {
  invalid_state: 'abuse.error.invalid_state',
  not_found: 'abuse.error.not_found',
  unavailable: 'abuse.error.unavailable',
  rate_limited: 'common.error.rate_limited',
  invalid_request: 'abuse.error.invalid_request',
  invalid_response: 'abuse.error.unavailable',
  unauthenticated: 'common.error.unauthenticated',
};

function Org({ id }: { id: string }) {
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
                      <Org id={item.orgId} />
                    </Td>
                    <Td>
                      <span className="adm-flag">{t(`companies.flag.${item.flag}`)}</span>
                    </Td>
                    <Td>{item.createdAt === null ? t('common.none') : dateTime(item.createdAt)}</Td>
                    <Td>
                      <Button
                        variant="ghost"
                        aria-label={t('abuse.clear.aria', { flag: t(`flag.short.${item.flag}`), org: item.orgId })}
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

function SignupRow({ row, open, onMark }: { row: SignupSignal; open: ReadonlySet<string>; onMark: (org: string, flag: SignupFlag) => void }) {
  const { t, number, dateTime } = useI18n();
  const n = (value: number | null): string => (value === null ? t('common.none') : number(value));
  return (
    <tr>
      <Td>
        <Org id={row.orgId} />
      </Td>
      <Td>{row.createdAt === null ? t('common.none') : dateTime(row.createdAt)}</Td>
      <Td numeric>{row.addressKnown === false ? t('abuse.addressUnknown') : n(row.companiesFromAddress)}</Td>
      <Td numeric>{n(row.checksInFirstWindow)}</Td>
      <Td numeric>{row.refusedTargets === null ? t('abuse.notCounted') : number(row.refusedTargets)}</Td>
      <Td>
        {row.flags.length === 0 ? (
          <span className="adm-state">{t('abuse.signals.none')}</span>
        ) : (
          <span className="adm-flag">
            {row.flags.map((f) => (
              <span key={f}>{t(`companies.flag.${f}`)}</span>
            ))}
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
                aria-label={t('abuse.mark.aria', { flag: t(`flag.short.${f}`), org: row.orgId })}
                onClick={() => {
                  onMark(row.orgId, f);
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

function SignupsSection({ open, onMark }: { open: ReadonlySet<string>; onMark: (org: string, flag: SignupFlag) => void }) {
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

function ConfirmChange({ change, mutation, onClose }: { change: FlagChange | null; mutation: ReturnType<typeof useFlagChange>; onClose: () => void }) {
  const { t } = useI18n();
  // `isPending` comes with the next render; two clicks in one frame would both pass it. The ref holds at once.
  const busy = useRef(false);
  // A reset of the mutation (a new confirmation was asked) drops the callbacks of `mutate`: the ref is released with it.
  const pending = mutation.isPending;
  useEffect(() => {
    if (!pending) busy.current = false;
  }, [pending]);
  const confirm = (): void => {
    if (change === null || busy.current || mutation.isPending) return;
    busy.current = true;
    mutation.mutate(change, {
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
      onClose={onClose}
      role="alertdialog"
      dismissOnBackdrop={false}
      title={t(isSet ? 'abuse.confirm.setTitle' : 'abuse.confirm.clearTitle')}
      actions={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" loading={mutation.isPending} onClick={confirm}>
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
            <Org id={change.target.org} />
          </DialogText>
          <DialogText>{t('abuse.confirm.audit')}</DialogText>
          {mutation.isError && (
            <p role="alert" className="adm-error">
              {t(CHANGE_ERROR[errorCode(mutation.error)])}
            </p>
          )}
        </>
      )}
    </Dialog>
  );
}

/** "Абузы и лимиты": sign-up signals and the stored abuse flags (GET /signups, GET /abuse-flags, PUT/DELETE a flag). */
export function AbusePage() {
  const { t } = useI18n();
  const client = useQueryClient();
  const [change, setChange] = useState<FlagChange | null>(null);
  const mutation = useFlagChange();
  const flags = useOpenFlags();
  const open = new Set((flags.data?.items ?? []).map((item) => flagKey(item.orgId, item.flag)));
  const ask = (next: FlagChange): void => {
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
            void client.invalidateQueries({ queryKey: ['admin', 'flags'] });
            void client.invalidateQueries({ queryKey: ['admin', 'signups'] });
          }}
        >
          {t('common.refresh')}
        </Button>
      </div>
      <OpenFlagsSection
        onClear={(item) => {
          ask({ action: 'clear', target: { org: item.orgId, flag: item.flag } });
        }}
      />
      <SignupsSection
        open={open}
        onMark={(org, flag) => {
          ask({ action: 'set', target: { org, flag } });
        }}
      />
      <section aria-labelledby="adm-limits" className="adm-section">
        <h2 id="adm-limits" className="adm-subtitle">
          {t('abuse.limits.title')}
        </h2>
        <NotAvailable compact text={t('abuse.limits.text')} />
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
