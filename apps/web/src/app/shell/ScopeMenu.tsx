import { BookOpen } from '@phosphor-icons/react/dist/ssr/BookOpen';
import { documentationUrl } from './documentation';
import { initialsOf } from '@dozor/ui/avatar';
import { Menu, type MenuItem } from '@dozor/ui/menu';
import { Buildings } from '@phosphor-icons/react/dist/ssr/Buildings';
import { Check } from '@phosphor-icons/react/dist/ssr/Check';
import { CaretUpDown } from '@phosphor-icons/react/dist/ssr/CaretUpDown';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { Moon } from '@phosphor-icons/react/dist/ssr/Moon';
import { Sun } from '@phosphor-icons/react/dist/ssr/Sun';
import { Translate } from '@phosphor-icons/react/dist/ssr/Translate';
import { UserCircle } from '@phosphor-icons/react/dist/ssr/UserCircle';
import { useNavigate } from '@tanstack/react-router';
import { useI18n } from '../i18n/context';
import { appMessages } from '../i18n/app-messages';
import { useServices, useSession } from '../services';
import { useTheme } from '../theme/ThemeProvider';
import { useProfileTarget } from './nav';
import { shellMessages } from './shell-messages';

/** Items to switch the environment of the current company and then the company itself; the current one carries a check mark. */
function useScopeItems(): MenuItem[] {
  const t = appMessages.useT();
  const { session } = useServices();
  const state = useSession();
  const items: MenuItem[] = [];
  const mark = (on: boolean) => (on ? <Check size={14} aria-hidden="true" /> : <span className="app-mark-spacer" aria-hidden="true" />);
  for (const env of state.company?.environments ?? []) {
    const current = state.environment?.id === env.id;
    items.push({
      id: `env:${env.id}`,
      label: <span className="app-menu-label">{mark(current)}<Cube size={15} aria-hidden="true" />{env.name}{current && <span className="dz-sr-only"> ({t('current')})</span>}</span>,
      onSelect: () => { if (state.company) session.select(state.company.id, env.id); },
    });
  }
  if (state.snapshot.companies.length > 1) {
    for (const company of state.snapshot.companies) {
      const current = state.company?.id === company.id;
      items.push({
        id: `company:${company.id}`,
        label: <span className="app-menu-label">{mark(current)}<Buildings size={15} aria-hidden="true" />{company.name}{current && <span className="dz-sr-only"> ({t('current')})</span>}</span>,
        onSelect: () => { session.select(company.id, null); },
      });
    }
  }
  return items;
}

/** "Acme / production" box of the sidebar and the drawer (neutral-800, radius 8). A menu button with the arrow keys. */
export function Switcher() {
  const t = appMessages.useT();
  const state = useSession();
  const items = useScopeItems();
  const company = state.company?.name ?? '';
  const env = state.environment?.name ?? '';
  // The name comes from the content, not from an aria-label: an aria-label replaced the visible "Acme production" with a text that did
  // not contain it as it reads (axe label-content-name-mismatch, T-375 D8). The purpose and the comma are for screen readers only.
  return (
    <Menu
      items={items}
      triggerClassName="app-switcher"
      trigger={
        <>
          <span className="app-switcher-text">
            <span><span className="dz-sr-only">{`${t('switcher')}:`}</span> {company}<span className="dz-sr-only">,</span></span>
            {' '}
            <span className="app-switcher-env">{env}</span>
          </span>
          <CaretUpDown size={16} aria-hidden="true" className="app-switcher-caret" />
        </>
      }
    />
  );
}

/** Theme and language toggles as menu items (rail and narrow layouts keep them in the profile menu). */
export function usePreferenceItems(): MenuItem[] {
  const tShell = shellMessages.useT();
  const t = appMessages.useT();
  const { theme, toggle } = useTheme();
  const { locale, setLocale } = useI18n();
  return [
    {
      id: 'pref:docs',
      label: <span className="app-menu-label"><BookOpen size={15} aria-hidden="true" />{tShell('docs')}</span>,
      onSelect: () => { window.open(documentationUrl(locale), '_blank', 'noopener,noreferrer'); },
    },
    {
      id: 'pref:theme',
      label: <span className="app-menu-label">{theme === 'dark' ? <Sun size={15} aria-hidden="true" /> : <Moon size={15} aria-hidden="true" />}{theme === 'dark' ? t('themeToLight') : t('themeToDark')}</span>,
      onSelect: toggle,
    },
    {
      id: 'pref:language',
      label: <span className="app-menu-label"><Translate size={15} aria-hidden="true" />{locale === 'ru' ? t('languageToEn') : t('languageToRu')}</span>,
      onSelect: () => { setLocale(locale === 'ru' ? 'en' : 'ru'); },
    },
  ];
}

/** Avatar menu of the compact layouts: the profile (X1), switch scope, theme and language. */
export function ProfileMenu() {
  const t = appMessages.useT();
  const state = useSession();
  const scope = useScopeItems();
  const prefs = usePreferenceItems();
  const tShell = shellMessages.useT();
  const navigate = useNavigate();
  const target = useProfileTarget();
  const name = state.snapshot.user.name ?? state.snapshot.user.email;
  const profile: MenuItem[] = target === null ? [] : [{
    id: 'profile',
    label: <span className="app-menu-label"><span className="app-mark-spacer" aria-hidden="true" /><UserCircle size={15} aria-hidden="true" />{tShell('myProfile')}</span>,
    onSelect: () => { void navigate({ to: target }); },
  }];
  return (
    <Menu
      label={`${t('profile')}: ${name}`}
      align="end"
      items={[...profile, ...scope, ...prefs]}
      triggerClassName="app-avatar-button"
      // The initials are drawn by CSS (::before, data-initials), not a text node: the trigger's name stays "Профиль: <name>", and its
      // visible text no longer contradicts that name (WCAG 2.5.3, axe label-content-name-mismatch, D15 found by the T-374 E2E run).
      trigger={<span className="dz-avatar dz-avatar-sm app-avatar-initials" data-initials={initialsOf(name)} aria-hidden="true" />}
    />
  );
}
