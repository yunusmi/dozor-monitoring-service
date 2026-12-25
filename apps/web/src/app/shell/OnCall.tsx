import { shellMessages } from './shell-messages';
import { BookOpen } from '@phosphor-icons/react/dist/ssr/BookOpen';
import { documentationUrl } from './documentation';
import { Avatar } from '@dozor/ui/avatar';
import { IconButton } from '@dozor/ui/button';
import { Moon } from '@phosphor-icons/react/dist/ssr/Moon';
import { Sun } from '@phosphor-icons/react/dist/ssr/Sun';
import { Translate } from '@phosphor-icons/react/dist/ssr/Translate';
import { useQuery } from '@tanstack/react-query';
import { queryKey } from '../api/keys';
import { Boundary } from '../Boundary';
import { useI18n, useFormat } from '../i18n/context';
import { appMessages } from '../i18n/app-messages';
import { useServices, useSession } from '../services';
import { useTheme } from '../theme/ThemeProvider';

/** "Сейчас дежурит" block at the bottom of the sidebar and of the drawer. A failure inside it costs the block, not the panel. */
export function OnCall() {
  return (
    <Boundary fallback={<OnCallFallback />}>
      <OnCallBlock />
    </Boundary>
  );
}

function OnCallFallback() {
  const t = appMessages.useT();
  return (
    <div className="app-oncall">
      <span className="app-oncall-title">{t('onCall')}</span>
      <span className="app-oncall-none">{t('onCallError')}</span>
    </div>
  );
}

function OnCallBlock() {
  const t = appMessages.useT();
  const format = useFormat();
  const { bootstrap } = useServices();
  const { company, environment } = useSession();
  const enabled = company !== null && environment !== null;
  const query = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId: environment?.id ?? null }, 'oncall', 'now'),
    queryFn: ({ signal }) => (enabled ? bootstrap.loadOnCall(company.id, environment.id, signal) : Promise.resolve(null)),
    enabled,
  });
  const person = query.data ?? null;
  // An invalid date from the server must not throw out of render.
  const until = (() => {
    if (person?.until === null || person?.until === undefined) return null;
    try {
      return format.date(person.until, { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    } catch {
      return null;
    }
  })();
  return (
    <div className="app-oncall">
      <span className="app-oncall-title">{t('onCall')}</span>
      {person === null ? (
        <span className="app-oncall-none">{query.isPending && enabled ? t('loading') : query.isError ? t('onCallError') : t('onCallNobody')}</span>
      ) : (
        <div className="app-oncall-person">
          <Avatar name={person.name} size="sm" active decorative />
          <span className="app-oncall-text">
            <span>{person.name}</span>
            {until !== null && <span className="app-oncall-until">{t('onCallUntil', { time: until })}</span>}
          </span>
        </div>
      )}
    </div>
  );
}

/** Theme and language buttons for the full-size sidebar and the drawer. */
export function PreferenceButtons() {
  const tShell = shellMessages.useT();
  const t = appMessages.useT();
  const { theme, toggle } = useTheme();
  const { locale, setLocale } = useI18n();
  return (
    <div className="app-prefs">
      <a className="dz-btn dz-btn-ghost dz-btn-icon" href={documentationUrl(locale)} target="_blank" rel="noopener noreferrer" aria-label={tShell('docs')} title={tShell('docs')}>
        <BookOpen size={17} aria-hidden="true" />
      </a>
      <IconButton
        variant="ghost"
        label={theme === 'dark' ? t('themeToLight') : t('themeToDark')}
        icon={theme === 'dark' ? <Sun size={17} aria-hidden="true" /> : <Moon size={17} aria-hidden="true" />}
        onClick={toggle}
      />
      <IconButton
        variant="ghost"
        label={locale === 'ru' ? t('languageToEn') : t('languageToRu')}
        icon={<Translate size={17} aria-hidden="true" />}
        onClick={() => { setLocale(locale === 'ru' ? 'en' : 'ru'); }}
      />
    </div>
  );
}
