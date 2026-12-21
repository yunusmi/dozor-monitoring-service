import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineFeature, defineMessages } from '../../app/public';
import type { ModuleLoaders } from '../../app/features/registry';
import { snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { probeLoaders, renderProbe } from './auth.test-utils';
import { createFakeAuthSource } from './fake';
import { landingPath, ONBOARDING_PATH } from './landing';
import { LoginView } from './LoginPage';
import { clearPendingSignupPassword, rememberPendingEmail, rememberPendingSignupPassword } from './validation';
import { VerifyEmailView } from './VerifyEmailPage';

// T-375 D4: the first sign-in of an account without a company went to `/`, whose guard threw a ForbiddenError (logged in the console)
// before the "no access" screen forwarded to the wizard. D11: on /signup the links inside a line of text differed by colour only.

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  clearPendingSignupPassword();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

const PASSWORD = 'correct-horse-battery-staple';
const OWNER = snapshotWithRole('owner');
const NO_COMPANY = { user: OWNER.user, companies: [] };

const stubMessages = defineMessages('landingstub', { ru: { home: 'Обзор', wizard: 'Мастер' }, en: { home: 'Overview', wizard: 'Wizard' } });
/** The auth feature and the probe, plus `/` that needs a company (like the overview) and the wizard open to anybody signed in. */
const loaders: ModuleLoaders = {
  ...probeLoaders,
  '/src/features/landingstub/feature.ts': () => Promise.resolve({
    default: defineFeature({
      id: 'landingstub',
      i18n: [stubMessages],
      routes: [
        { id: 'landingstub.home', path: '/', access: { kind: 'role', minRole: 'viewer' }, title: stubMessages.ref('home'), component: () => Promise.resolve({ default: () => <h1>Обзор</h1> }) },
        { id: 'landingstub.wizard', path: ONBOARDING_PATH, access: { kind: 'signed-in' }, layout: 'bare', title: stubMessages.ref('wizard'), component: () => Promise.resolve({ default: () => <h1>Мастер</h1> }) },
      ],
    }),
  }),
};

async function pasteCode(code: string): Promise<void> {
  const cell = (await screen.findAllByRole('textbox')).find((el) => /Цифра 1 из 6/.test(el.getAttribute('aria-label') ?? ''));
  if (cell === undefined) throw new Error('no code cell');
  fireEvent.paste(cell, { clipboardData: { getData: () => code } });
}

/** Every path the app went through, and every console line that speaks of a refusal. */
function watch(app: Awaited<ReturnType<typeof renderProbe>>) {
  const visited: string[] = [];
  app.app.router.history.subscribe(() => { visited.push(app.app.router.history.location.pathname); });
  const logged: string[] = [];
  const keep = (...args: unknown[]): void => { logged.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(' ')); };
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
  return { visited, refusals: () => logged.filter((l) => /forbidden/i.test(l)) };
}

describe('D4: the first sign-in of an account without a company lands in the wizard, never through a refusal', () => {
  it('verify-email (the sign-up path): straight to the wizard; `/` is never opened, nothing is logged', async () => {
    rememberPendingEmail('you@company.ru');
    rememberPendingSignupPassword('you@company.ru', PASSWORD);
    const app = await renderProbe(<VerifyEmailView source={createFakeAuthSource()} />, { path: '/probe', fake: { snapshot: NO_COMPANY, signedOut: true }, boot: { loaders } });
    const seen = watch(app);
    app.fake.state = { snapshot: NO_COMPANY };
    await pasteCode('482913');
    expect(await screen.findByRole('heading', { name: 'Мастер' })).toBeTruthy();
    expect(app.app.router.state.location.pathname).toBe(ONBOARDING_PATH);
    expect(seen.visited).not.toContain('/');
    expect(screen.queryByText('Нет доступа')).toBeNull();
    expect(seen.refusals()).toEqual([]);
  });

  it('verify-email with a company: the overview, as before', async () => {
    rememberPendingEmail('you@company.ru');
    rememberPendingSignupPassword('you@company.ru', PASSWORD);
    const app = await renderProbe(<VerifyEmailView source={createFakeAuthSource()} />, { path: '/probe', fake: { snapshot: OWNER, signedOut: true }, boot: { loaders } });
    app.fake.state = { snapshot: OWNER };
    await pasteCode('482913');
    expect(await screen.findByRole('heading', { name: 'Обзор' })).toBeTruthy();
    expect(app.app.router.state.location.pathname).toBe('/');
  });

  it('sign-in of an account without a company: the wizard, not through `/`', async () => {
    const app = await renderProbe(<LoginView source={createFakeAuthSource()} />, { path: '/probe', fake: { snapshot: NO_COMPANY, signedOut: true }, boot: { loaders } });
    const seen = watch(app);
    app.fake.state = { snapshot: NO_COMPANY };
    await screen.findByRole('heading', { name: 'С возвращением' });
    const form = within(screen.getByRole('heading', { name: 'С возвращением' }).closest('section') as HTMLElement);
    fireEvent.change(form.getByLabelText(/Почта/), { target: { value: 'you@company.ru' } });
    fireEvent.change(form.getByLabelText(/Пароль/), { target: { value: PASSWORD } });
    fireEvent.click(form.getByRole('button', { name: 'Войти' }));
    expect(await screen.findByRole('heading', { name: 'Мастер' })).toBeTruthy();
    expect(seen.visited).not.toContain('/');
    expect(seen.refusals()).toEqual([]);
  });

  it('landingPath: next first; else the wizard only for a signed-in account without a company', () => {
    const signedIn = { status: 'authenticated', snapshot: OWNER, company: null, environment: null } as const;
    expect(landingPath(signedIn, null)).toBe(ONBOARDING_PATH);
    expect(landingPath(signedIn, '/invites/accept')).toBe('/invites/accept');
    const company = OWNER.companies[0];
    if (company === undefined) throw new Error('fixture');
    expect(landingPath({ ...signedIn, company: { ...company, unrestrictedScope: true } }, null)).toBe('/');
    // not signed in (a failed load): the guard of `/` decides, as before
    expect(landingPath({ status: 'signed-out' }, null)).toBe('/');
    expect(landingPath({ status: 'error', error: new Error('x') }, null)).toBe('/');
  });
});

describe('D11: a link inside a line of text is told apart by more than colour (axe link-in-text-block)', () => {
  const css = readFileSync(join(process.cwd(), 'src/features/auth/auth.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  /** The declarations of the rule whose selector list contains `selector` exactly. */
  const declarationsOf = (selector: string): string[] => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => (m[1] ?? '').split(',').map((s) => s.trim()).includes(selector))
    .map((m) => m[2] ?? '');

  it('every link and link button of /signup that sits in a line of text is one the underline rule covers', async () => {
    await renderProbe(<LoginView source={createFakeAuthSource()} />, { path: '/probe', fake: { signedOut: true } });
    await screen.findByRole('heading', { name: 'С возвращением' });
    const accept = screen.getByRole('link', { name: 'Принять' });
    const inText = [...document.querySelectorAll('p a, p button')].filter((el) => (el.parentElement?.textContent ?? '').trim() !== (el.textContent ?? '').trim());
    expect(inText).toContain(accept);
    for (const el of inText) {
      expect(el.closest('.auth-footer-meta'), el.outerHTML).not.toBeNull();
      expect(el.classList.contains('auth-link') || el.classList.contains('auth-link-button'), el.outerHTML).toBe(true);
    }
  });

  it('the rule underlines them in every state, not only on hover', () => {
    for (const selector of ['.auth-footer-meta .auth-link', '.auth-footer-meta .auth-link-button']) {
      expect(declarationsOf(selector).join(';'), selector).toMatch(/text-decoration:\s*underline/);
    }
  });
});
