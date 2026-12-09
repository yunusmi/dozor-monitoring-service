import { Avatar } from '@dozor/ui/avatar';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Tag } from '@dozor/ui/tag';
import { Envelope } from '@phosphor-icons/react/dist/ssr/Envelope';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createBrowserDesktopApi, ErrorScreen, isAbort, isApiError, queryKey, useApi, useI18n, useSession, type DesktopApi } from '../../app/public';
import { DesktopCard } from './DesktopCard';
import { messages, type MessageKey } from './messages';
import { PairingCard } from './PairingCard';
import { createHttpProfileSource, type PersonalRule, type ProfileMe, type ProfileSource } from './source';
import './profile.css';

const NAME_MAX = 120;
const FALLBACK_ZONES = ['Europe/Moscow', 'Europe/Kaliningrad', 'Europe/Samara', 'Asia/Yekaterinburg', 'Asia/Novosibirsk', 'Asia/Vladivostok', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'UTC'];

export function timeZoneOptions(current: string): string[] {
  let all: string[] = FALLBACK_ZONES;
  try {
    const listed = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.('timeZone');
    if (listed !== undefined && listed.length > 0) all = listed;
  } catch {
    // an old browser: the short list
  }
  return all.includes(current) ? all : [current, ...all];
}

/** The call may have reached the server although no answer came (timeout, 5xx, an unreadable 2xx): "not saved" would be a guess. */
export function mayHaveBeenApplied(error: unknown): boolean {
  if (isApiError(error)) return error.mayHaveBeenApplied || error.status >= 500 || error.status === 408 || error.code === 'invalid_response';
  if (typeof error !== 'object' || error === null) return false;
  return ('mayHaveBeenApplied' in error && error.mayHaveBeenApplied === true) || ('name' in error && error.name === 'TimeoutError');
}

const CHANNEL_KEY: Record<string, MessageKey> = { push: 'channelPush', telegram: 'channelTelegram', email: 'channelEmail' };

function RuleRow({ rule }: { rule: PersonalRule }) {
  const t = messages.useT();
  const step = (s: PersonalRule['steps'][number]): string => {
    const channel = t(CHANNEL_KEY[s.channel] ?? 'channelUnknown');
    if (s.delaySeconds === 0) return t('stepNow', { channel });
    if (s.delaySeconds % 60 === 0) return t('stepAfterMin', { channel, minutes: s.delaySeconds / 60 });
    return t('stepAfterSec', { channel, seconds: s.delaySeconds });
  };
  return (
    <li className="profile-rule">
      <span className="profile-rule-when">{rule.severity === 'critical' ? t('ruleCritical') : t('ruleWarning')}</span>
      <span className="profile-chips">
        {rule.steps.map((s, i) => <Tag key={`${String(i)}-${s.channel}`} variant="neutral">{step(s)}</Tag>)}
        {rule.quietHours !== null && <Tag variant="neutral">{t('ruleQuiet', { from: rule.quietHours.from, to: rule.quietHours.to })}</Tag>}
        {rule.onlyOnShift && <Tag variant="neutral">{t('ruleOnShift')}</Tag>}
      </span>
    </li>
  );
}

function RulesBlock({ source, enabled }: { source: ProfileSource; enabled: boolean }) {
  const t = messages.useT();
  const { company } = useSession();
  const rules = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId: null }, 'profile', 'rules'),
    queryFn: ({ signal }) => source.loadRules(signal),
    enabled,
    retry: (count, error) => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1,
  });
  let body;
  if (!enabled) body = <p className="profile-meta">{t('rulesEmpty')}</p>;
  else if (rules.isPending) body = <p role="status" className="profile-meta">{t('loading')}</p>;
  else if (rules.isError) body = <p className="profile-meta">{t('rulesError')} <Button variant="ghost" onClick={() => { void rules.refetch(); }}>{t('rulesRetry')}</Button></p>;
  else if (rules.data.length === 0) body = <p className="profile-meta">{t('rulesEmpty')}</p>;
  else body = <ul className="profile-rules">{rules.data.map((r, i) => <RuleRow key={`${String(i)}-${r.severity}`} rule={r} />)}</ul>;
  return (
    <section className="profile-block" aria-labelledby="profile-rules-h">
      <h2 id="profile-rules-h" className="profile-kicker">{t('rulesKicker')}</h2>
      {body}
    </section>
  );
}

function SettingsForm({ me, source, onSaved, onStale }: { me: ProfileMe; source: ProfileSource; onSaved: (next: ProfileMe) => void; onStale: () => void }) {
  const t = messages.useT();
  const { locale: uiLocale, setLocale } = useI18n();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [name, setName] = useState(me.name ?? '');
  const [timezone, setTimezone] = useState(me.timezone);
  const [locale, setLocaleChoice] = useState<'ru' | 'en'>(me.locale);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<MessageKey | null>(null);
  const [saved, setSaved] = useState(false);
  const zones = useMemo(() => timeZoneOptions(me.timezone), [me.timezone]);
  // A refetch (after an unknown outcome, or a change from another tab) brings the stored values. A field the person has NOT edited
  // (it still shows the previous stored value) takes the new one; an edited (dirty) field keeps what the person typed. A changed
  // language is followed by the interface.
  const stored = useRef({ name: me.name ?? '', timezone: me.timezone, locale: me.locale });
  useEffect(() => {
    const before = stored.current;
    const next = { name: me.name ?? '', timezone: me.timezone, locale: me.locale };
    if (before.name === next.name && before.timezone === next.timezone && before.locale === next.locale) return;
    stored.current = next;
    setName((current) => (current === before.name ? next.name : current));
    setTimezone((current) => (current === before.timezone ? next.timezone : current));
    setLocaleChoice((current) => (current === before.locale ? next.locale : current));
    if (before.locale !== next.locale && next.locale !== uiLocale) setLocale(next.locale);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only the stored values drive this
  }, [me.name, me.timezone, me.locale]);
  const trimmed = name.trim();
  const nameError: MessageKey | undefined = trimmed.length > NAME_MAX ? 'nameTooLong' : undefined;

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || nameError !== undefined) return;
    const patch = {
      ...(trimmed !== '' && trimmed !== (me.name ?? '') ? { name: trimmed } : {}),
      ...(timezone !== me.timezone ? { timezone } : {}),
      ...(locale !== me.locale ? { locale } : {}),
    };
    if (Object.keys(patch).length === 0) { setSaved(true); return; }
    setBusy(true);
    setFailure(null);
    setSaved(false);
    try {
      const next = await source.updateMe(patch);
      if (next.locale !== uiLocale) setLocale(next.locale);
      onSaved(next);
      if (mounted.current) setSaved(true);
    } catch (error) {
      if (!isAbort(error)) {
        const maybe = mayHaveBeenApplied(error);
        if (maybe) onStale();
        if (mounted.current) {
          if (maybe) setFailure('failMaybe');
          else if (isApiError(error, 'forbidden')) setFailure('failForbidden');
          else if (isApiError(error, 'validation_failed')) setFailure('failValidation');
          else setFailure('failGeneric');
        }
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  return (
    <form className="profile-block" aria-labelledby="profile-settings-h" onSubmit={(e) => { void submit(e); }} noValidate>
      <h2 id="profile-settings-h" className="profile-kicker">{t('settingsKicker')}</h2>
      {failure !== null && <Banner tone="problem" announce="assertive" title={t(failure)} />}
      <p role="status" className="dz-sr-only">{saved ? t('saved') : ''}</p>
      <div className="profile-fields">
        <Field label={t('fieldName')} error={nameError === undefined ? undefined : t(nameError)}>
          {(c) => <Input {...c} autoComplete="name" value={name} disabled={busy} onChange={(e) => { setName(e.target.value); setSaved(false); }} />}
        </Field>
        <Field label={t('fieldTimezone')}>
          {(c) => (
            <Select {...c} value={timezone} disabled={busy} onChange={(e) => { setTimezone(e.target.value); setSaved(false); }}>
              {zones.map((z) => <option key={z} value={z}>{z}</option>)}
            </Select>
          )}
        </Field>
        <Field label={t('fieldLocale')}>
          {(c) => (
            <Select {...c} value={locale} disabled={busy} onChange={(e) => { setLocaleChoice(e.target.value === 'en' ? 'en' : 'ru'); setSaved(false); }}>
              <option value="ru">{t('localeRu')}</option>
              <option value="en">{t('localeEn')}</option>
            </Select>
          )}
        </Field>
        <Field label={t('fieldLogin')}>
          {(c) => <Input {...c} readOnly value={me.mfaEnabled ? t('loginWith2fa') : t('loginNo2fa')} />}
        </Field>
      </div>
      <div className="profile-row">
        <Button variant="primary" type="submit" loading={busy}>{t('save')}</Button>
        {saved && <span className="profile-meta" aria-hidden="true">{t('saved')}</span>}
      </div>
    </form>
  );
}

export interface ProfileViewProps {
  readonly source: ProfileSource;
  readonly desktop?: DesktopApi;
  readonly clock?: () => number;
}

/** The screen X1 with the M13 switch. `source` and `desktop` are explicit parameters (tests and demo bring fakes). */
export function ProfileView({ source, desktop, clock }: ProfileViewProps) {
  const t = messages.useT();
  const client = useQueryClient();
  const { company } = useSession();
  const browserApi = useMemo(() => desktop ?? createBrowserDesktopApi(), [desktop]);
  const key = queryKey({ orgId: company?.id ?? '', envId: null }, 'profile', 'me');
  const me = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => source.loadMe(signal),
    retry: (count, error) => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1,
  });

  if (me.isError && isApiError(me.error, 'forbidden')) return <ErrorScreen kind="forbidden" />;
  if (me.isError) return <ErrorScreen kind="server" onRetry={() => { void me.refetch(); }} />;
  if (me.isPending) return <p role="status" className="profile-meta">{t('loading')}</p>;

  const data = me.data;
  const display = data.name ?? data.email;
  return (
    <div className="profile-page">
      <header className="profile-head">
        <Avatar name={display} size="lg" decorative />
        <div className="profile-head-text">
          <h1 className="profile-title">{t('title')}</h1>
          <span className="profile-sub">{data.email}</span>
        </div>
      </header>
      <div className="profile-main">
        <section className="profile-block" aria-labelledby="profile-contacts-h">
          <h2 id="profile-contacts-h" className="profile-kicker">{t('contactsKicker')}</h2>
          <div className="profile-contact">
            <Envelope size={19} aria-hidden="true" />
            <span className="profile-contact-text"><span>{t('contactEmail')}</span><span className="profile-meta">{data.email}</span></span>
            <span className="profile-meta">{t('contactEmailState')}</span>
          </div>
          <p className="profile-meta">{t('contactsNote')}</p>
        </section>
        <RulesBlock source={source} enabled={company !== undefined} />
        <SettingsForm
          me={data}
          source={source}
          onSaved={(next) => { client.setQueryData(key, next); }}
          onStale={() => { void client.invalidateQueries({ queryKey: key }); }}
        />
        <nav className="profile-meta" aria-label={t('accessLinks')}>
          <Link to="/settings/security">{t('securityLink')}</Link>
          {' · '}
          <Link to="/settings/sessions">{t('sessionsLink')}</Link>
        </nav>
      </div>
      <aside className="profile-side">
        <PairingCard source={source} {...(clock === undefined ? {} : { clock })} />
        <DesktopCard source={source} desktop={browserApi} userId={data.id} {...(clock === undefined ? {} : { clock })} />
      </aside>
    </div>
  );
}

/** In `vite --mode demo` (development only) the screen runs on the fake source: there is no server yet. */
function useDemo(): { source: ProfileSource; desktop: DesktopApi } | null {
  const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [value, setValue] = useState<{ source: ProfileSource; desktop: DesktopApi } | null>(null);
  useEffect(() => {
    if (!demo) return;
    void import('./fake').then((m) => { setValue({ source: m.createFakeProfileSource(), desktop: m.createFakeDesktopApi() }); });
  }, [demo]);
  return value;
}

export default function ProfilePage() {
  const api = useApi();
  const http = useMemo(() => createHttpProfileSource(api), [api]);
  const demo = useDemo();
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  if (demoMode && demo === null) return null;
  return <ProfileView source={demo?.source ?? http} {...(demo === null ? {} : { desktop: demo.desktop })} />;
}
