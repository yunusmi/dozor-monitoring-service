import type { BoundFunctions, queries } from '@testing-library/dom';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { create } from 'qrcode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { NetworkError, TimeoutError } from '../../app/api/errors';
import { snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { ForgotPasswordView } from './ForgotPasswordPage';
import { InviteAcceptView } from './InviteAcceptPage';
import { LoginView } from './LoginPage';
import { OAuthCallbackView } from './OAuthCallbackPage';
import { ResetPasswordView } from './ResetPasswordPage';
import { SecurityView } from './SecurityPage';
import { SessionsView } from './SessionsPage';
import { VerifyEmailView } from './VerifyEmailPage';
import { renderProbe } from './auth.test-utils';
import { FakeMfaRejected, createFakeAuthSource, type FakeAuthOptions } from './fake';
import { PENDING_EMAIL_KEY, captureResetToken, clearPendingSignupPassword, dropResetToken, markOAuthPending, readPendingSignupPassword, rememberPendingEmail, rememberPendingSignupPassword } from './validation';
import feature from './feature';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  clearPendingSignupPassword();
  dropResetToken();
  window.history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const SECRET_PASSWORD = 'correct-horse-battery-staple';
const fail = (code: ConstructorParameters<typeof ApiError>[0]['code'], status = 400) => () => new ApiError({ code, status, message: 'server says no' });

type Page = Awaited<ReturnType<typeof renderProbe>>;

function path(app: Page): string {
  return app.app.router.state.location.pathname;
}

function input(label: string | RegExp): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>(label);
}

/** Puts a whole code in the way an autofill or a paste does: one event on the first cell. */
async function pasteCode(code: string): Promise<void> {
  const cell = (await screen.findAllByRole('textbox')).find((el) => /Цифра 1 из 6|Digit 1 of 6/.test(el.getAttribute('aria-label') ?? ''));
  if (cell === undefined) throw new Error('no code cell');
  fireEvent.paste(cell, { clipboardData: { getData: () => code } });
}

/** Everything a person or a script could read: markup, text, and the VALUE of every field (React keeps it as a property). */
function dumpedDom(): string {
  const values = Array.from(document.querySelectorAll('input')).map((i) => i.value).join('|');
  return `${document.body.innerHTML}|${values}`;
}

function loginCard(): HTMLElement {
  const card = screen.getByRole('heading', { name: 'С возвращением' }).closest('section');
  if (card === null) throw new Error('no sign-in card');
  return card;
}

async function fillLogin(password = SECRET_PASSWORD): Promise<BoundFunctions<typeof queries>> {
  await screen.findByRole('heading', { name: 'С возвращением' });
  const form = within(loginCard());
  fireEvent.change(form.getByLabelText(/Почта/), { target: { value: 'you@company.io' } });
  fireEvent.change(form.getByLabelText(/Пароль/), { target: { value: password } });
  return form;
}

describe('sign-in and sign-up (O1)', () => {
  it('shows both forms, labelled, with the OAuth buttons and the recovery link', async () => {
    await renderProbe(<LoginView source={createFakeAuthSource()} />);
    await screen.findByRole('heading', { name: 'Создать аккаунт' });
    expect(screen.getByRole('button', { name: 'GitHub' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Google' })).toBeTruthy();
    expect(within(loginCard()).getByLabelText(/Почта/)).toBeTruthy();
    expect(within(loginCard()).getByLabelText(/Пароль/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Забыли пароль?' })).toBeTruthy();
  });

  it('validates on the client, marks the field invalid, describes the error and moves the focus to the first one', async () => {
    const source = createFakeAuthSource();
    await renderProbe(<LoginView source={source} />);
    await screen.findByRole('heading', { name: 'С возвращением' });
    const form = within(loginCard());
    fireEvent.click(form.getByRole('button', { name: 'Войти' }));
    const email = form.getByLabelText(/Почта/);
    await waitFor(() => { expect(email.getAttribute('aria-invalid')).toBe('true'); });
    expect(document.activeElement).toBe(email);
    const describedBy = (email.getAttribute('aria-describedby') ?? '').split(' ')[0] ?? '';
    expect(document.getElementById(describedBy)?.textContent).toContain('Введите рабочую почту');
    expect(source.state.calls).toEqual([]);

    fireEvent.change(email, { target: { value: 'you@company.io' } });
    fireEvent.click(form.getByRole('button', { name: 'Войти' }));
    const pw = form.getByLabelText(/Пароль/);
    await waitFor(() => { expect(pw.getAttribute('aria-invalid')).toBe('true'); });
    expect(document.activeElement).toBe(pw);
  });

  it('sign-up checks the 12 character rule before any request and shows the strength', async () => {
    const source = createFakeAuthSource();
    await renderProbe(<LoginView source={source} />);
    const pane = (await screen.findByRole('heading', { name: 'Создать аккаунт' })).closest('section');
    if (pane === null) throw new Error('no sign-up pane');
    const s = within(pane);
    fireEvent.change(s.getByLabelText(/Рабочая почта/), { target: { value: 'you@company.io' } });
    fireEvent.change(s.getByLabelText(/Пароль/), { target: { value: 'short' } });
    expect(s.getByRole('meter').getAttribute('aria-valuetext')).toBe('Слабый');
    fireEvent.click(s.getByRole('button', { name: 'Продолжить' }));
    await s.findByText('Пароль должен быть не короче 12 символов.');
    expect(document.activeElement).toBe(s.getByLabelText(/Пароль/));
    expect(source.state.calls).toEqual([]);
  });

  it('sign-up with a good password goes to the code screen and keeps the safe return address', async () => {
    const source = createFakeAuthSource();
    const app = await renderProbe(<LoginView source={source} />, { path: '/probe?next=%2Fservices' });
    const pane = (await screen.findByRole('heading', { name: 'Создать аккаунт' })).closest('section');
    if (pane === null) throw new Error('no sign-up pane');
    const s = within(pane);
    fireEvent.change(s.getByLabelText(/Рабочая почта/), { target: { value: 'you@company.io' } });
    fireEvent.change(s.getByLabelText(/Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(s.getByRole('button', { name: 'Продолжить' }));
    await waitFor(() => { expect(path(app)).toBe('/verify-email'); });
    expect(app.app.router.state.location.search).toMatchObject({ next: '/services' });
    // the address travels by sessionStorage, not by the URL
    expect(app.app.router.state.location.href).not.toContain('company.io');
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBe('you@company.io');
    // the password is kept in memory for the code screen and nowhere else
    expect(readPendingSignupPassword('you@company.io')).toBe(SECRET_PASSWORD);
    expect(JSON.stringify({ ...localStorage })).not.toContain(SECRET_PASSWORD);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(SECRET_PASSWORD);
    expect(app.app.router.state.location.href).not.toContain(SECRET_PASSWORD);
    expect(JSON.stringify(source.state.calls)).not.toContain(SECRET_PASSWORD);
  });

  it('a wrong password: a neutral message, the password is emptied everywhere and never reaches the calls log', async () => {
    const source = createFakeAuthSource({ failWith: fail('invalid_credentials', 401) });
    await renderProbe(<LoginView source={source} />);
    const form = await fillLogin();
    fireEvent.click(form.getByRole('button', { name: 'Войти' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Неверная почта или пароль.');
    expect(alert.textContent).not.toMatch(/не существует|не найден|exist/i);
    expect(form.getByLabelText<HTMLInputElement>(/Пароль/).value).toBe('');
    expect(dumpedDom()).not.toContain(SECRET_PASSWORD);
    expect(JSON.stringify(source.state.calls)).not.toContain(SECRET_PASSWORD);
    expect(document.activeElement).toBe(form.getByLabelText(/Почта/));
  });

  it('a pending request blocks a second submit and shows the busy state', async () => {
    const source = createFakeAuthSource({ delayMs: 30 });
    await renderProbe(<LoginView source={source} />);
    const form = await fillLogin();
    const button = form.getByRole('button', { name: 'Войти' });
    fireEvent.click(button);
    await waitFor(() => { expect(button.getAttribute('aria-busy')).toBe('true'); });
    fireEvent.click(button);
    fireEvent.submit(button.closest('form') as HTMLFormElement);
    await waitFor(() => { expect(source.state.calls.filter((c) => c.startsWith('login:'))).toHaveLength(1); });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(source.state.calls.filter((c) => c.startsWith('login:'))).toHaveLength(1);
  });

  it('a locked account and an unreachable server have their own messages', async () => {
    await renderProbe(<LoginView source={createFakeAuthSource({ failWith: fail('account_locked', 423) })} />);
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    expect((await screen.findByRole('alert')).textContent).toContain('заблокирован на 15 минут');
    cleanup();

    const offline = new Error('network error');
    offline.name = 'NetworkError';
    await renderProbe(<LoginView source={createFakeAuthSource({ failWith: () => offline })} />);
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    expect((await screen.findByRole('alert')).textContent).toContain('могло уже примениться');
  });

  it('after sign-in the user goes to the safe return address, and never to a foreign one', async () => {
    const app = await renderProbe(<LoginView source={createFakeAuthSource()} />, { path: '/probe?next=%2Fincidents%3Fenv%3Dprod' });
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(path(app)).toBe('/incidents'); });
    expect(app.app.router.state.location.search).toMatchObject({ env: 'prod' });
    cleanup();

    const evil = await renderProbe(<LoginView source={createFakeAuthSource()} />, { path: '/probe?next=%2F%2Fevil.test%2Fx' });
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(path(evil)).not.toBe('/probe'); });
    expect(evil.app.router.state.location.href).not.toContain('evil');
  });

  it('with 2FA on, the code step follows; a wrong code shows the attempts left, a right one signs in', async () => {
    const source = createFakeAuthSource({ mfaRequired: true });
    const app = await renderProbe(<LoginView source={source} />, { path: '/probe?next=%2Fincidents' });
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    await screen.findByRole('heading', { name: 'Код подтверждения' });
    expect(dumpedDom()).not.toContain(SECRET_PASSWORD);

    await pasteCode('111111');
    await screen.findByText(/Неверный код/);
    // the tries left come from the response header, not from the message text
    expect(screen.getByText(/Осталось 4 попытки\./)).toBeTruthy();
    for (const cell of screen.getAllByRole('textbox')) expect((cell as HTMLInputElement).value).toBe('');

    await pasteCode('482913');
    await waitFor(() => { expect(path(app)).toBe('/incidents'); });
    expect(JSON.stringify(source.state.calls)).not.toMatch(/482913|111111/);
  });

  it('a backup code works through its own field and is emptied after submit', async () => {
    const source = createFakeAuthSource({ mfaRequired: true });
    const app = await renderProbe(<LoginView source={source} />);
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Войти резервным кодом' }));

    fireEvent.change(input(/Резервный код/), { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    await screen.findByText(/от 6 до 32 символов/);
    expect(input(/Резервный код/).getAttribute('aria-invalid')).toBe('true');

    fireEvent.change(input(/Резервный код/), { target: { value: 'WRONG-CODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    await screen.findByText(/Неверный код/);
    expect(input(/Резервный код/).value).toBe('');

    fireEvent.change(input(/Резервный код/), { target: { value: '7KQ2-91XA' } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(path(app)).toBe('/'); });
    expect(JSON.stringify(source.state.calls)).not.toContain('7KQ2');
  });

  it('OAuth leaves for the provider with only the safe return address', async () => {
    const onExternalRedirect = vi.fn();
    const base = createFakeAuthSource();
    const source = { ...base, oauthAuthorizeUrl: (provider: string, next?: string | null) => `https://idp.test/${provider}?next=${encodeURIComponent(next ?? '')}` };
    await renderProbe(<LoginView source={source} onExternalRedirect={onExternalRedirect} />, { path: '/probe?next=%2F%2Fevil.test' });
    fireEvent.click(await screen.findByRole('button', { name: 'GitHub' }));
    expect(onExternalRedirect).toHaveBeenCalledWith('https://idp.test/github?next=');
  });

  it('has one "remember" switch, off by default, in the sign-in card only', async () => {
    await renderProbe(<LoginView source={createFakeAuthSource()} />);
    await screen.findByRole('heading', { name: 'С возвращением' });
    const boxes = screen.getAllByRole<HTMLInputElement>('checkbox');
    expect(boxes).toHaveLength(1);
    expect(boxes[0]?.checked).toBe(false);
    expect(within(loginCard()).getByRole('checkbox', { name: 'Запомнить на 30 дней' })).toBe(boxes[0]);
  });

  it('OAuth sets the pending marker of the provider before leaving', async () => {
    await renderProbe(<LoginView source={createFakeAuthSource()} onExternalRedirect={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Google' }));
    expect(sessionStorage.getItem('oauth_pending:google')).toMatch(/^[\d-]+\.\d+$/);
    expect(sessionStorage.getItem('oauth_pending:github')).toBeNull();
  });

  it('is in English when the session says so', async () => {
    const owner = snapshotWithRole('owner');
    await renderProbe(<LoginView source={createFakeAuthSource()} />, { fake: { snapshot: { ...owner, user: { ...owner.user, locale: 'en' } } } });
    expect(await screen.findByRole('heading', { name: 'Create an account' })).toBeTruthy();
  });
});

describe('email code (A1)', () => {
  const open = (options: FakeAuthOptions = {}, query = '', email: string | null = 'you@company.io') => {
    if (email !== null) rememberPendingEmail(email);
    const source = createFakeAuthSource(options);
    return { source, page: renderProbe(<VerifyEmailView source={source} />, { path: `/probe${query}` }) };
  };

  it('a pasted code is submitted at once and signs the user in', async () => {
    rememberPendingSignupPassword('you@company.io', SECRET_PASSWORD);
    const { source, page } = open({}, '?next=%2Fservices');
    const app = await page;
    await screen.findByRole('heading', { name: 'Проверьте почту' });
    expect(screen.getByText('you@company.io')).toBeTruthy();
    await pasteCode('482913');
    await waitFor(() => { expect(path(app)).toBe('/services'); });
    expect(source.state.calls[0]).toBe('verifyEmail:you@company.io');
  });

  it('a wrong and an expired code are shown at the field, the cells are emptied, the focus returns to the code', async () => {
    await open().page;
    await pasteCode('000000');
    await screen.findByText(/Неверный код/);
    const first = screen.getAllByRole('textbox')[0] as HTMLInputElement;
    expect(first.getAttribute('aria-invalid')).toBe('true');
    expect(first.value).toBe('');
    expect(document.activeElement).toBe(first);
    cleanup();

    await open({ failWith: fail('code_expired') }).page;
    await pasteCode('482913');
    await screen.findByText(/Код истёк/);
  });

  it('exposes the one-time-code autofill and the digit labels', async () => {
    await open().page;
    const cells = await screen.findAllByRole('textbox');
    expect(cells).toHaveLength(6);
    expect(cells[0]?.getAttribute('autocomplete')).toBe('one-time-code');
    expect(cells[2]?.getAttribute('aria-label')).toBe('Цифра 3 из 6');
  });

  it('asks for the address when it is not in the link; the resend has a countdown', async () => {
    const { source, page } = open({}, '', null);
    await page;
    expect(await screen.findByLabelText(/Почта/)).toBeTruthy();
    expect(screen.getByText('Отправить ещё раз через 1:00')).toBeTruthy();
    await pasteCode('482913');
    await screen.findByText('Введите рабочую почту.');
    expect(document.activeElement).toBe(input(/Почта/));
    expect(source.state.calls).toEqual([]);
  });

  it('ignores an address in the URL; shows the field when the stored one is unusable', async () => {
    const { page } = open({}, '?email=evil%40x.io', 'not-an-email');
    await page;
    expect(await screen.findByLabelText(/Почта/)).toBeTruthy();
    expect(screen.queryByText('evil@x.io')).toBeNull();
  });

  it('a resend for an unknown address answers like a success', async () => {
    const source = createFakeAuthSource();
    source.resendVerification = () => Promise.reject(new ApiError({ code: 'not_found', status: 404, message: 'x' }));
    rememberPendingEmail('ghost@company.io');
    await renderProbe(<VerifyEmailView source={source} resendCooldownSeconds={0} />, { path: '/probe' });
    await screen.findByRole('heading', { name: 'Проверьте почту' });
    fireEvent.click(await screen.findByRole('button', { name: 'Отправить ещё раз' }));
    await screen.findByText('Новое письмо отправлено.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a validation_failed that names the email goes to the email field', async () => {
    const source = createFakeAuthSource({ failWith: () => new ApiError({ code: 'validation_failed', status: 400, field: 'email', message: 'x' }) });
    await renderProbe(<ForgotPasswordView source={source} />);
    fireEvent.change(await screen.findByLabelText(/Рабочая почта/), { target: { value: 'ghost@company.io' } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить ссылку' }));
    await screen.findByText(/Проверьте формат почты/);
    expect(screen.getByLabelText(/Рабочая почта/).getAttribute('aria-invalid')).toBe('true');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a server failure is a banner, not a field error', async () => {
    await open({ failWith: fail('rate_limited', 429) }).page;
    await pasteCode('482913');
    expect((await screen.findByRole('alert')).textContent).toContain('Слишком много запросов');
  });
});

describe('password reset (A2)', () => {
  it('forgot: the same neutral answer whatever the server says about the address', async () => {
    for (const options of [{}, { failWith: fail('not_found', 404) }]) {
      await renderProbe(<ForgotPasswordView source={createFakeAuthSource(options)} />);
      fireEvent.change(await screen.findByLabelText(/Рабочая почта/), { target: { value: 'ghost@company.io' } });
      fireEvent.click(screen.getByRole('button', { name: 'Отправить ссылку' }));
      await screen.findByText(/Если аккаунт с такой почтой существует/);
      cleanup();
    }
  });

  it('forgot: a failure is shown, an invalid address is stopped on the client', async () => {
    await renderProbe(<ForgotPasswordView source={createFakeAuthSource({ failWith: fail('rate_limited', 429) })} />);
    fireEvent.change(await screen.findByLabelText(/Рабочая почта/), { target: { value: 'ghost@company.io' } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить ссылку' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Слишком много запросов');
    cleanup();

    const source = createFakeAuthSource();
    await renderProbe(<ForgotPasswordView source={source} />);
    fireEvent.change(await screen.findByLabelText(/Рабочая почта/), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Отправить ссылку' }));
    await screen.findByText(/Проверьте формат почты/);
    expect(source.state.calls).toEqual([]);
  });

  it('the reset token leaves the address bar at once but the page keeps working with it', async () => {
    const source = createFakeAuthSource();
    const app = await renderProbe(<ResetPasswordView source={source} />, { path: '/probe#token=demo' });
    await screen.findByLabelText(/^Пароль/);
    await waitFor(() => { expect(app.app.router.state.location.href).not.toContain('token'); });
    fireEvent.change(input(/^Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/Ещё раз/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    await screen.findByRole('heading', { name: 'Пароль обновлён' });
  });

  it('the reset texts promise no lifetime of the link', async () => {
    await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />, { path: '/probe#token=demo' });
    await screen.findByLabelText(/^Пароль/);
    expect(document.body.textContent).not.toMatch(/30 минут/);
  });

  it('reset without a token is the 410 page of a dead link, with "Запросить новую" instead of "Войти"', async () => {
    const app = await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Ссылка больше не работает' })).toBeTruthy();
    expect(screen.getByText('Ошибка 410')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Войти' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Запросить новую' }));
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/forgot-password'); });
  });

  it('reset checks length and the confirmation, then saves and leaves no password behind', async () => {
    const source = createFakeAuthSource();
    await renderProbe(<ResetPasswordView source={source} />, { path: '/probe#token=demo' });
    const pw = await screen.findByLabelText(/^Пароль/);
    fireEvent.change(pw, { target: { value: 'short' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    await screen.findByText('Пароль должен быть не короче 12 символов.');
    expect(document.activeElement).toBe(pw);

    fireEvent.change(pw, { target: { value: SECRET_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/Ещё раз/), { target: { value: `${SECRET_PASSWORD}x` } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    await screen.findByText('Пароли не совпадают.');
    expect(source.state.calls).toEqual([]);

    fireEvent.change(screen.getByLabelText(/Ещё раз/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    await screen.findByRole('heading', { name: 'Пароль обновлён' });
    expect(dumpedDom()).not.toContain(SECRET_PASSWORD);
    expect(JSON.stringify(source.state.calls)).not.toContain(SECRET_PASSWORD);
  });

  it('an expired token becomes the 410 page and a leaked password is explained; no password stays behind', async () => {
    await renderProbe(<ResetPasswordView source={createFakeAuthSource({ failWith: fail('token_expired') })} />, { path: '/probe#token=old' });
    fireEvent.change(await screen.findByLabelText(/^Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/Ещё раз/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Запросить новую' })).toBeTruthy();
    expect(dumpedDom()).not.toContain(SECRET_PASSWORD);
    cleanup();

    await renderProbe(<ResetPasswordView source={createFakeAuthSource({ failWith: fail('password_leaked') })} />, { path: '/probe#token=demo' });
    fireEvent.change(await screen.findByLabelText(/^Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/Ещё раз/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    await screen.findByText(/встречался в публичных утечках/);
    expect(input(/^Пароль/).getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input(/^Пароль/));
  });
});

describe('invitation (A5)', () => {
  it('shows a loading state, then the company, the role and the form; joins and signs in', async () => {
    const source = createFakeAuthSource({ delayMs: 20 });
    const app = await renderProbe(<InviteAcceptView source={source} />, { path: '/probe#token=demo' });
    expect(await screen.findByRole('status')).toBeTruthy();
    await screen.findByRole('button', { name: 'Присоединиться' });
    expect(screen.getByText('Acme')).toBeTruthy();
    expect(screen.getByText('Инженер')).toBeTruthy();
    // the preview is fetched once, not again on every render
    expect(source.state.calls.filter((c) => c.startsWith('invitePreview'))).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Присоединиться' }));
    await screen.findByText('Введите ваше имя.');
    expect(document.activeElement).toBe(input(/^Имя/));

    fireEvent.change(input(/^Имя/), { target: { value: 'Дима' } });
    fireEvent.change(input(/Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Присоединиться' }));
    await waitFor(() => { expect(path(app)).toBe('/'); });
    expect(JSON.stringify(source.state.calls)).not.toContain(SECRET_PASSWORD);
  });

  it('sets a no-referrer policy while the page is mounted and removes it after', async () => {
    const source = createFakeAuthSource();
    await renderProbe(<InviteAcceptView source={source} />, { path: '/probe#token=demo' });
    await screen.findByRole('button', { name: 'Присоединиться' });
    expect(document.head.querySelectorAll('meta[name="referrer"][content="no-referrer"]')).toHaveLength(1);
    cleanup();
    expect(document.head.querySelector('meta[name="referrer"]')).toBeNull();
  });

  it('shows the inviter when present and nothing when absent', async () => {
    await renderProbe(<InviteAcceptView source={createFakeAuthSource()} />, { path: '/probe#token=demo' });
    expect(await screen.findByText('Пригласил(а): Аня Ковалёва')).toBeTruthy();
    cleanup();
    await renderProbe(<InviteAcceptView source={createFakeAuthSource({ invitePreview: { inviterName: null } })} />, { path: '/probe#token=demo' });
    await screen.findByRole('button', { name: 'Присоединиться' });
    expect(document.body.textContent).not.toContain('Пригласил');
  });

  it('env_scope [] has its own text, distinct from all environments (null) and from a list', async () => {
    await renderProbe(<InviteAcceptView source={createFakeAuthSource({ invitePreview: { envScope: [] } })} />, { path: '/probe#token=demo' });
    expect(await screen.findByText(/архивным окружениям/)).toBeTruthy();
    cleanup();
    await renderProbe(<InviteAcceptView source={createFakeAuthSource({ invitePreview: { envScope: null } })} />, { path: '/probe#token=demo' });
    await screen.findByRole('button', { name: 'Присоединиться' });
    expect(document.body.textContent).not.toMatch(/архивным/);
    cleanup();
    await renderProbe(<InviteAcceptView source={createFakeAuthSource()} />, { path: '/probe#token=demo' });
    await screen.findByText('production, staging');
    expect(document.body.textContent).not.toMatch(/архивным/);
  });

  it('the invitation token is read from #token=, leaves the address before any request, and is sent only in the path', async () => {
    window.history.replaceState(null, '', '/invites/accept#token=demo');
    const source = createFakeAuthSource();
    const real = source.getInvitePreview.bind(source);
    const hashAtRequest: string[] = [];
    source.getInvitePreview = (token, signal) => { hashAtRequest.push(window.location.hash); return real(token, signal); };
    const app = await renderProbe(<InviteAcceptView source={source} />, { path: '/probe#token=demo' });
    await screen.findByRole('button', { name: 'Присоединиться' });
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain('token');
    await waitFor(() => { expect(app.app.router.state.location.href).not.toContain('token'); });
    expect(hashAtRequest).toEqual(['']);
    expect(source.state.calls.filter((c) => c.startsWith('invitePreview:demo'))).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Присоединиться' })).toBeTruthy();
  });

  it('an old ?token= invitation link is shown as expired and is never sent to the server (Q-88)', async () => {
    const source = createFakeAuthSource();
    const app = await renderProbe(<InviteAcceptView source={source} />, { path: '/probe?token=old-secret' });
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    expect(screen.getByText('Ею уже воспользовались, или её срок вышел. Попросите новую у того, кто её прислал')).toBeTruthy();
    await waitFor(() => { expect(app.app.router.state.location.href).not.toContain('old-secret'); });
    // the cleaned address keeps the page of the dead link
    expect(screen.getByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    expect(source.state.calls.filter((c) => c.startsWith('invite'))).toEqual([]);
    expect(screen.queryByRole('button', { name: 'Присоединиться' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Войти' })).toBeTruthy();
  });

  it('a missing token and a used, expired or unknown invitation are the 410 page of a dead link, with "Войти"', async () => {
    await renderProbe(<InviteAcceptView source={createFakeAuthSource()} />);
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    cleanup();

    const app = await renderProbe(<InviteAcceptView source={createFakeAuthSource()} />, { path: '/probe#token=other' });
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    expect(screen.getByText('Ошибка 410')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/login'); });
  });

  it('a preview that fails on the network or the server names that, never "may already have been applied", and retries (T-160)', async () => {
    const cases: [Error, RegExp][] = [
      [new NetworkError(new TypeError('offline')), /Нет ответа от сервера/],
      [new TimeoutError(15_000), /отвечает слишком долго/],
      [new ApiError({ code: 'internal', status: 503, message: 'x' }), /Сервер не смог ответить/],
      [new ApiError({ code: 'invalid_response', status: 200, message: 'x' }), /Сервер не смог ответить/],
      [new ApiError({ code: 'rate_limited', status: 429, message: 'x' }), /Слишком много запросов/],
    ];
    for (const [error, text] of cases) {
      const source = createFakeAuthSource();
      let failing = true;
      const real = source.getInvitePreview.bind(source);
      source.getInvitePreview = (token, signal) => (failing ? Promise.reject(error) : real(token, signal));
      await renderProbe(<InviteAcceptView source={source} />, { path: '/probe#token=demo' });
      expect(await screen.findByRole('heading', { name: 'Не удалось открыть приглашение' })).toBeTruthy();
      expect(screen.getByText(text)).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/могло уже примениться/);
      failing = false;
      fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
      expect(await screen.findByRole('button', { name: 'Присоединиться' })).toBeTruthy();
      cleanup();
    }
  });
});

describe('OAuth callback', () => {
  it('finishes the sign-in and goes to the safe address', async () => {
    markOAuthPending('github');
    const app = await renderProbe(<OAuthCallbackView source={createFakeAuthSource()} provider="github" />, { path: '/probe?code=abc&state=xyz&next=%2Fservices' });
    expect(await screen.findByRole('heading', { name: 'Вход через провайдера' })).toBeTruthy();
    await waitFor(() => { expect(path(app)).toBe('/services'); });
  });

  it('an unknown provider is refused without any request', async () => {
    const source = createFakeAuthSource();
    await renderProbe(<OAuthCallbackView source={source} provider="evil" />, { path: '/probe?code=abc&state=xyz' });
    expect((await screen.findByRole('alert')).textContent).toContain('Неизвестный провайдер');
    expect(source.state.calls).toEqual([]);
  });

  it('missing parameters are an error with a way back', async () => {
    await renderProbe(<OAuthCallbackView source={createFakeAuthSource()} provider="github" />, { path: '/probe' });
    expect((await screen.findByRole('alert')).textContent).toContain('отсутствуют параметры');
    expect(screen.getByRole('button', { name: 'Ко входу' })).toBeTruthy();
  });

  it('a lost connection can be retried as it is', async () => {
    let failing = true;
    const offline = new Error('network error');
    offline.name = 'NetworkError';
    const source = createFakeAuthSource({ failWith: () => (failing ? offline : null) });
    markOAuthPending('google');
    await renderProbe(<OAuthCallbackView source={source} provider="google" />, { path: '/probe?code=abc&state=xyz' });
    expect((await screen.findByRole('alert')).textContent).toContain('могло уже примениться');
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => { expect(source.state.calls.filter((c) => c.startsWith('oauth:'))).toHaveLength(2); });
  });

  it('any other failure is not "wrong password", has no retry, and offers a fresh start with the provider', async () => {
    const source = createFakeAuthSource({ failWith: fail('token_invalid') });
    markOAuthPending('google');
    await renderProbe(<OAuthCallbackView source={source} provider="google" />, { path: '/probe?code=abc&state=xyz' });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Вход не подтверждён');
    expect(alert.textContent).not.toContain('пароль');
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
    let markerAtRedirect: string | null = null;
    source.oauthAuthorizeUrl = () => {
      markerAtRedirect = sessionStorage.getItem('oauth_pending:google');
      return '/auth/oauth/nowhere';
    };
    fireEvent.click(screen.getByRole('button', { name: 'Начать заново с провайдером' }));
    expect(markerAtRedirect).not.toBeNull();
  });

  it('a provider that refused (error=access_denied) has its own text and no exchange', async () => {
    const source = createFakeAuthSource();
    markOAuthPending('github');
    await renderProbe(<OAuthCallbackView source={source} provider="github" />, { path: '/probe?error=access_denied&state=xyz' });
    expect((await screen.findByRole('alert')).textContent).toBe('Вход через провайдера отменён.');
    expect(source.state.calls).toEqual([]);
    expect(sessionStorage.getItem('oauth_pending:github')).toBeNull();
  });

  it('login CSRF: without the marker of this tab nothing is exchanged until the user confirms', async () => {
    const source = createFakeAuthSource();
    const app = await renderProbe(<OAuthCallbackView source={source} provider="github" />, { path: '/probe?code=planted&state=xyz&next=%2Fservices' });
    expect(await screen.findByRole('heading', { name: 'Продолжить вход через GitHub?' })).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(source.state.calls).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить' }));
    await waitFor(() => { expect(path(app)).toBe('/services'); });
    expect(source.state.calls.filter((c) => c.startsWith('oauth:'))).toHaveLength(1);
  });

  it('the marker of another provider does not allow it, and the marker is single-use', async () => {
    markOAuthPending('google');
    const source = createFakeAuthSource();
    await renderProbe(<OAuthCallbackView source={source} provider="github" />, { path: '/probe?code=c&state=s' });
    await screen.findByRole('heading', { name: 'Продолжить вход через GitHub?' });
    expect(source.state.calls).toEqual([]);
    cleanup();

    markOAuthPending('github');
    const second = createFakeAuthSource();
    await renderProbe(<OAuthCallbackView source={second} provider="github" />, { path: '/probe?code=c&state=s' });
    await waitFor(() => { expect(second.state.calls).toHaveLength(1); });
    expect(sessionStorage.getItem('oauth_pending:github')).toBeNull();
  });

  it('with the marker there is exactly one exchange under StrictMode (double effects)', async () => {
    markOAuthPending('github');
    const source = createFakeAuthSource({ delayMs: 20 });
    await renderProbe(<OAuthCallbackView source={source} provider="github" />, { path: '/probe?code=c&state=s', strictMode: true });
    await waitFor(() => { expect(source.state.calls.filter((c) => c.startsWith('oauth:'))).toHaveLength(1); });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(source.state.calls.filter((c) => c.startsWith('oauth:'))).toHaveLength(1);
  });
});

describe('two-factor setup (A3, A4)', () => {
  it('loading, then the intro; a failed setup is a message with a second try', async () => {
    let failing = true;
    const source = createFakeAuthSource({ delayMs: 15 });
    const original = source.setupMfa.bind(source);
    source.setupMfa = (key, signal) => (failing ? Promise.reject(new ApiError({ code: 'internal', status: 500, message: 'x' })) : original(key, signal));
    await renderProbe(<SecurityView source={source} />, { path: '/probe' });
    expect(await screen.findByRole('status')).toBeTruthy();
    await screen.findByRole('heading', { name: 'Двухфакторная защита (2FA)' });
    fireEvent.click(screen.getByRole('button', { name: 'Настроить 2FA' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Не удалось получить ответ: действие могло уже примениться. Проверьте состояние и повторите, повтор безопасен.');
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Настроить 2FA' }));
    await screen.findByRole('img', { name: /QR-код/ });
  });

  it('while backup codes are shown, leaving asks first and can be cancelled', async () => {
    const source = createFakeAuthSource();
    const app = await renderProbe(<SecurityView source={source} />, { path: '/probe' });
    fireEvent.click(await screen.findByRole('button', { name: 'Настроить 2FA' }));
    await pasteCode('482913');
    await screen.findByRole('heading', { name: 'Сохраните резервные коды' });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    void app.app.router.navigate({ to: '/forgot-password' });
    await waitFor(() => { expect(confirm).toHaveBeenCalledTimes(1); });
    expect(path(app)).toBe('/probe');
    confirm.mockReturnValue(true);
    void app.app.router.navigate({ to: '/forgot-password' });
    await waitFor(() => { expect(path(app)).toBe('/forgot-password'); });
  });

  it('a profile that cannot be loaded is an error screen with a retry', async () => {
    const source = createFakeAuthSource();
    let calls = 0;
    source.getMe = () => { calls += 1; return Promise.reject(new ApiError({ code: 'validation_failed', status: 400, message: 'x' })); };
    await renderProbe(<SecurityView source={source} />, { path: '/probe' });
    const retry = await screen.findByRole('button', { name: /Повторить|Обновить/ });
    const before = calls;
    fireEvent.click(retry);
    await waitFor(() => { expect(calls).toBeGreaterThan(before); });
  });

  it('shows the QR and the key as text, rejects a wrong code, then shows the backup codes once', async () => {
    const source = createFakeAuthSource();
    await renderProbe(<SecurityView source={source} />, { path: '/probe' });
    fireEvent.click(await screen.findByRole('button', { name: 'Настроить 2FA' }));
    const qr = await screen.findByRole('img', { name: /QR-код/ });
    expect(qr.querySelector('path')?.getAttribute('d')?.length).toBeGreaterThan(100);
    expect(screen.getByText('JBSW Y3DP EHPK 3PXP')).toBeTruthy();

    await pasteCode('111111');
    await screen.findByText(/Неверный код/);
    await pasteCode('482913');
    await screen.findByRole('heading', { name: 'Сохраните резервные коды' });
    expect(screen.getByText('7KQ2-91XA')).toBeTruthy();
    expect(screen.queryByRole('img', { name: /QR-код/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Коды сохранены' }));
    await screen.findByRole('heading', { name: 'Двухфакторная защита включена' });
    expect(dumpedDom()).not.toContain('7KQ2-91XA');
    expect(dumpedDom()).not.toContain('JBSWY3DPEHPK3PXP');
    expect(JSON.stringify(source.state.calls)).not.toMatch(/7KQ2|482913|JBSW/);
  });
});

describe('sessions (A6)', () => {
  it('loads the list, marks this device, ends one session, and ends all others after a confirmation', async () => {
    const source = createFakeAuthSource({ delayMs: 10 });
    await renderProbe(<SessionsView source={source} />, { path: '/probe' });
    expect(await screen.findByRole('status')).toBeTruthy();
    await screen.findByRole('heading', { name: 'Где вы вошли' });
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByText('Chrome · macOS')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Завершить' })).toHaveLength(3);

    fireEvent.click(screen.getAllByRole('button', { name: 'Завершить' })[0] as HTMLElement);
    await waitFor(() => { expect(screen.getAllByRole('listitem')).toHaveLength(3); });
    expect((await screen.findByText(/Завершена 1 сессия/)).closest('[role="status"]')).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Выйти везде, кроме этого' }));
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Завершить сессии' }));
    await waitFor(() => { expect(screen.getAllByRole('listitem')).toHaveLength(1); });
    await screen.findByText(/Завершены 2 сессии/);
  });

  it('a list that cannot be loaded is an error screen; an empty list says so; a failed revoke is a banner', async () => {
    const broken = createFakeAuthSource();
    broken.listSessions = () => Promise.reject(new ApiError({ code: 'validation_failed', status: 400, message: 'x' }));
    await renderProbe(<SessionsView source={broken} />, { path: '/probe' });
    expect(await screen.findByRole('button', { name: /Повторить|Обновить/ })).toBeTruthy();
    cleanup();

    const empty = createFakeAuthSource();
    empty.listSessions = () => Promise.resolve([]);
    await renderProbe(<SessionsView source={empty} />, { path: '/probe' });
    expect(await screen.findByText('Активных сессий нет')).toBeTruthy();
    cleanup();

    const flaky = createFakeAuthSource();
    flaky.revokeSession = () => Promise.reject(new ApiError({ code: 'internal', status: 500, message: 'x' }));
    await renderProbe(<SessionsView source={flaky} />, { path: '/probe' });
    fireEvent.click((await screen.findAllByRole('button', { name: 'Завершить' }))[0] as HTMLElement);
    expect((await screen.findByRole('alert')).textContent).toBe('Не удалось получить ответ: действие могло уже примениться. Проверьте состояние и повторите, повтор безопасен.');
    // the list is read again after a failure too
    await waitFor(() => { expect(flaky.state.calls.filter((c) => c === 'listSessions').length).toBeGreaterThanOrEqual(2); });
  });

  it('signing out ends the session and goes to the sign-in page', async () => {
    const source = createFakeAuthSource();
    const app = await renderProbe(<SessionsView source={source} />, { path: '/probe' });
    fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }));
    await waitFor(() => { expect(source.state.calls).toContain('logout'); });
    await waitFor(() => { expect(path(app)).toBe('/login'); });
  });
});

describe('QR code', () => {
  const URL = 'otpauth://totp/Dozor:you@acme.test?secret=JBSWY3DPEHPK3PXP&issuer=Dozor';

  async function openSetup(): Promise<HTMLElement> {
    await renderProbe(<SecurityView source={createFakeAuthSource()} />, { path: '/probe' });
    fireEvent.click(await screen.findByRole('button', { name: 'Настроить 2FA' }));
    return screen.findByRole('img', { name: /QR-код/ });
  }

  it('is drawn by the kit renderer from the modules of the otpauth URL (row, column), the URL is not in the page', async () => {
    const svg = await openSetup();
    expect(svg.getAttribute('class')).toContain('dz-qr');
    const modules = create(URL, { errorCorrectionLevel: 'M' }).modules;
    const side = modules.size + 8;
    expect(svg.getAttribute('viewBox')).toBe(`0 0 ${String(side)} ${String(side)}`);
    // the first dark module of row 0 is the finder pattern at column 0, then module (0, size - 7) of the right finder
    expect(svg.querySelector('path')?.getAttribute('d')?.startsWith('M4 4h1v1h-1z')).toBe(true);
    expect(svg.querySelector('script, foreignObject, image, text, title')).toBeNull();
    expect(document.body.innerHTML).not.toContain('otpauth://');
  });

  it('is black on white with a quiet zone whatever the theme', async () => {
    const fills: string[][] = [];
    for (const theme of ['light', 'dark']) {
      document.documentElement.setAttribute('data-theme', theme);
      const svg = await openSetup();
      fills.push([svg.querySelector('rect')?.getAttribute('fill') ?? '', svg.querySelector('path')?.getAttribute('fill') ?? '']);
      expect(svg.parentElement?.getAttribute('style') ?? '').toBe('');
      cleanup();
    }
    expect(fills[0]).toEqual(['#fff', '#000']);
    expect(fills[1]).toEqual(fills[0]);
  });
});

const boom = () => new ApiError({ code: 'internal', status: 500, message: 'x' });

describe('unknown outcomes (the answer was lost, the action may have been applied)', () => {
  it('2FA: the code is kept, the same key is replayed, and the message says it may be applied', async () => {
    const source = createFakeAuthSource();
    const original = source.enableMfa.bind(source);
    const keys: string[] = [];
    let first = true;
    source.enableMfa = (code, key, signal) => {
      keys.push(key);
      if (first) { first = false; return Promise.reject(boom()); }
      return original(code, key, signal);
    };
    await renderProbe(<SecurityView source={source} />, { path: '/probe' });
    fireEvent.click(await screen.findByRole('button', { name: 'Настроить 2FA' }));
    await pasteCode('482913');
    expect((await screen.findByRole('alert')).textContent).toBe('Не удалось получить ответ: 2FA, возможно, уже включена. Мы проверяем состояние; если она не включилась, повторите код.');
    await waitFor(() => { expect(source.state.calls.filter((c) => c === 'getMe').length).toBeGreaterThanOrEqual(2); });
    // still in the setup, 2FA is not on, the entered digits are still in the cells
    expect(screen.getAllByRole<HTMLInputElement>('textbox').map((c) => c.value).join('')).toBe('482913');
    fireEvent.click(screen.getByRole('button', { name: 'Включить' }));
    await screen.findByRole('heading', { name: 'Сохраните резервные коды' });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it('2FA applied but the answer lost: the profile is read again, 2FA is shown as on, with the note about the missing codes', async () => {
    const source = createFakeAuthSource();
    const original = source.enableMfa.bind(source);
    source.enableMfa = async (code, key, signal) => {
      await original(code, key, signal);
      throw boom();
    };
    await renderProbe(<SecurityView source={source} />, { path: '/probe' });
    fireEvent.click(await screen.findByRole('button', { name: 'Настроить 2FA' }));
    await pasteCode('482913');
    await screen.findByRole('heading', { name: 'Двухфакторная защита включена' });
    expect(screen.getByText('Резервные коды не были показаны. Если вы их не сохранили, входите по коду из приложения: новые коды пока выпустить нельзя.')).toBeTruthy();
    expect(screen.queryByText('7KQ2-91XA')).toBeNull();
  });

  it('password reset: says the password may already be changed, keeps the form, replays the same key', async () => {
    const source = createFakeAuthSource();
    const original = source.resetPassword.bind(source);
    const keys: string[] = [];
    let first = true;
    source.resetPassword = (payload, key, signal) => {
      keys.push(key);
      if (first) { first = false; return Promise.reject(boom()); }
      return original(payload, key, signal);
    };
    await renderProbe(<ResetPasswordView source={source} />, { path: '/probe#token=demo' });
    fireEvent.change(await screen.findByLabelText(/^Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/Ещё раз/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Не удалось получить ответ: пароль, возможно, уже изменён. Попробуйте войти с новым паролем.');
    expect(input(/^Пароль/).value).toBe(SECRET_PASSWORD);
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    await screen.findByRole('heading', { name: 'Пароль обновлён' });
    expect(keys[1]).toBe(keys[0]);
  });

  it('sign-in: the "may already be applied" text, the form is kept', async () => {
    await renderProbe(<LoginView source={createFakeAuthSource({ failWith: boom })} />);
    const form = await fillLogin();
    fireEvent.click(form.getByRole('button', { name: 'Войти' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Не удалось получить ответ: действие могло уже примениться. Проверьте состояние и повторите, повтор безопасен.');
    expect(form.getByLabelText<HTMLInputElement>(/Пароль/).value).toBe(SECRET_PASSWORD);
  });
});

describe('round 2 details', () => {
  it('a logout that answers 401 counts as signed out', async () => {
    const source = createFakeAuthSource();
    source.logout = () => Promise.reject(new ApiError({ code: 'unauthenticated', status: 401, message: 'x' }));
    rememberPendingEmail('you@company.io');
    const app = await renderProbe(<SessionsView source={source} />, { path: '/probe' });
    fireEvent.click(await screen.findByRole('button', { name: 'Выйти' }));
    await waitFor(() => { expect(path(app)).toBe('/login'); });
    expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBeNull();
  });

  it('a stale marker (older than 10 minutes) does not allow an automatic exchange', async () => {
    sessionStorage.setItem('oauth_pending:github', `nonce.${String(Date.now() - 11 * 60 * 1000)}`);
    const source = createFakeAuthSource();
    await renderProbe(<OAuthCallbackView source={source} provider="github" />, { path: '/probe?code=c&state=s' });
    await screen.findByRole('heading', { name: 'Продолжить вход через GitHub?' });
    expect(source.state.calls).toEqual([]);
    expect(sessionStorage.getItem('oauth_pending:github')).toBeNull();
  });

  it('the code and the state leave the address at once, and the exchange still uses them', async () => {
    markOAuthPending('github');
    const source = createFakeAuthSource({ delayMs: 20 });
    const app = await renderProbe(<OAuthCallbackView source={source} provider="github" />, { path: '/probe?code=secretcode&state=secretstate&next=%2Fservices' });
    await waitFor(() => { expect(app.app.router.state.location.href).not.toContain('secretcode'); });
    await waitFor(() => { expect(path(app)).toBe('/services'); });
    expect(source.state.calls.filter((c) => c.startsWith('oauth:'))).toHaveLength(1);
  });

  it('the pending email is dropped after the code is accepted', async () => {
    rememberPendingEmail('you@company.io');
    await renderProbe(<VerifyEmailView source={createFakeAuthSource()} />, { path: '/probe' });
    await pasteCode('482913');
    await waitFor(() => { expect(sessionStorage.getItem(PENDING_EMAIL_KEY)).toBeNull(); });
  });

  it('email fields carry autocomplete=username (sign-in, sign-up, the read-only invite address) and reset has a hidden username', async () => {
    await renderProbe(<LoginView source={createFakeAuthSource()} />);
    await screen.findByRole('heading', { name: 'С возвращением' });
    expect(screen.getAllByLabelText(/Почта/).every((el) => el.getAttribute('autocomplete') === 'username')).toBe(true);
    expect(screen.getByLabelText(/Рабочая почта/).getAttribute('autocomplete')).toBe('username');
    cleanup();
    await renderProbe(<InviteAcceptView source={createFakeAuthSource()} />, { path: '/probe#token=demo' });
    expect((await screen.findByLabelText(/Почта/)).getAttribute('autocomplete')).toBe('username');
    cleanup();
    await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />, { path: '/probe#token=demo' });
    await screen.findByLabelText(/^Пароль/);
    expect(document.querySelector('input[autocomplete="username"][hidden]')).not.toBeNull();
  });

  it('"not in leaks" is not ticked before the server has checked', async () => {
    await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />, { path: '/probe#token=demo' });
    fireEvent.change(await screen.findByLabelText(/^Пароль/), { target: { value: SECRET_PASSWORD } });
    const item = screen.getByText('Не встречается в утечках паролей').closest('li');
    expect(item?.className).not.toContain('auth-rule-ok');
    expect(screen.getByText('Не короче 12 символов').closest('li')?.className).toContain('auth-rule-ok');
  });

  it('/signup has its own title', () => {
    const routes = feature.routes ?? [];
    const signup = routes.find((r) => r.path === '/signup');
    const login = routes.find((r) => r.path === '/login');
    expect(signup?.title).toEqual({ ns: 'auth', key: 'signupTitle' });
    expect(login?.title).not.toEqual(signup?.title);
  });

  it('the object URL of the downloaded backup codes is revoked on a later tick', async () => {
    const revoke = vi.fn();
    Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: revoke });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await renderProbe(<SecurityView source={createFakeAuthSource()} />, { path: '/probe' });
    fireEvent.click(await screen.findByRole('button', { name: 'Настроить 2FA' }));
    await pasteCode('482913');
    fireEvent.click(await screen.findByRole('button', { name: 'Скачать' }));
    expect(revoke).not.toHaveBeenCalled();
    await waitFor(() => { expect(revoke).toHaveBeenCalledWith('blob:x'); });
  });
});

describe('unknown outcome of invitation and email code (round 3)', () => {
  const U = 'Не удалось получить ответ: действие могло уже примениться. Проверьте состояние и повторите, повтор безопасен.';

  it('invitation: the form is kept, the same key is replayed, and if the server did apply it the user goes on', async () => {
    const source = createFakeAuthSource();
    const original = source.acceptInvite.bind(source);
    const keys: string[] = [];
    let first = true;
    source.acceptInvite = (token, payload, key, signal) => {
      keys.push(key);
      if (first) { first = false; return Promise.reject(boom()); }
      return original(token, payload, key, signal);
    };
    const app = await renderProbe(<InviteAcceptView source={source} />, { path: '/probe#token=demo', fake: { signedOut: true } });
    await screen.findByRole('button', { name: 'Присоединиться' });
    fireEvent.change(input(/^Имя/), { target: { value: 'Дима' } });
    fireEvent.change(input(/Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Присоединиться' }));
    expect((await screen.findByRole('alert')).textContent).toBe(U);
    expect(input(/Пароль/).value).toBe(SECRET_PASSWORD);
    expect(input(/^Имя/).value).toBe('Дима');
    // the server had applied it after all: the session read again now succeeds
    app.fake.state = { ...app.fake.state, signedOut: false };
    fireEvent.click(screen.getByRole('button', { name: 'Присоединиться' }));
    await waitFor(() => { expect(path(app)).not.toBe('/probe'); });
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it('invitation: when the session is still absent the user stays and can retry', async () => {
    const source = createFakeAuthSource();
    source.acceptInvite = () => Promise.reject(boom());
    const app = await renderProbe(<InviteAcceptView source={source} />, { path: '/probe#token=demo', fake: { signedOut: true } });
    await screen.findByRole('button', { name: 'Присоединиться' });
    fireEvent.change(input(/^Имя/), { target: { value: 'Дима' } });
    fireEvent.change(input(/Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Присоединиться' }));
    await screen.findByRole('alert');
    await waitFor(() => { expect(app.fake.loads).toBeGreaterThanOrEqual(2); });
    expect(path(app)).toBe('/probe');
  });

  it('email code: the code is kept, the same key is replayed, and the session is read again', async () => {
    rememberPendingEmail('you@company.io');
    const source = createFakeAuthSource();
    const original = source.verifyEmail.bind(source);
    const keys: string[] = [];
    let first = true;
    source.verifyEmail = (payload, key, signal) => {
      keys.push(key);
      if (first) { first = false; return Promise.reject(boom()); }
      return original(payload, key, signal);
    };
    const app = await renderProbe(<VerifyEmailView source={source} />, { path: '/probe', fake: { signedOut: true } });
    await pasteCode('482913');
    expect((await screen.findByRole('alert')).textContent).toBe(U);
    expect(screen.getAllByRole<HTMLInputElement>('textbox').map((c) => c.value).join('')).toBe('482913');
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Подтвердить' }).getAttribute('aria-busy')).toBeNull(); });
    expect(app.fake.loads).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    await waitFor(() => { expect(keys).toHaveLength(2); });
    expect(keys[1]).toBe(keys[0]);
  });

  it('email code: if the server had confirmed it, the re-read session signs in; whether the password was kept is not known, so it says so (T-205)', async () => {
    rememberPendingEmail('you@company.io');
    rememberPendingSignupPassword('you@company.io', SECRET_PASSWORD);
    const source = createFakeAuthSource({ failWith: boom });
    const app = await renderProbe(<VerifyEmailView source={source} />, { path: '/probe?next=%2Fservices', fake: { signedOut: true } });
    app.fake.state = { ...app.fake.state, signedOut: false };
    await pasteCode('482913');
    expect(await screen.findByRole('heading', { name: 'Почта подтверждена' })).toBeTruthy();
    expect(screen.getByText(/Если на почту пришло письмо со ссылкой/)).toBeTruthy();
    expect(path(app)).toBe('/probe');
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить' }));
    await waitFor(() => { expect(path(app)).toBe('/services'); });
  });

  it('email code: a lost answer, then a retry that says the password did not match, shows the mismatch, not "unknown" (T-205)', async () => {
    rememberPendingEmail('you@company.io');
    rememberPendingSignupPassword('you@company.io', SECRET_PASSWORD);
    const source = createFakeAuthSource({ signupPasswordMatches: false });
    const original = source.verifyEmail.bind(source);
    let first = true;
    source.verifyEmail = (payload, key, signal) => {
      if (first) { first = false; return Promise.reject(boom()); }
      return original(payload, key, signal);
    };
    const app = await renderProbe(<VerifyEmailView source={source} />, { path: '/probe', fake: { signedOut: true } });
    await pasteCode('482913');
    expect((await screen.findByRole('alert')).textContent).toBe(U);
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Подтвердить' }).getAttribute('aria-busy')).toBeNull(); });
    expect(app.fake.loads).toBeGreaterThanOrEqual(2);
    // the retry is answered: the password was not kept; the session read after it now succeeds
    app.fake.state = { ...app.fake.state, signedOut: false };
    const loadsBefore = app.fake.loads;
    fireEvent.click(screen.getByRole('button', { name: 'Подтвердить' }));
    expect(await screen.findByText(/не совпал с сохранённым/)).toBeTruthy();
    // after the signed-in session has been read (the moment the stale recheck used to fire), the mismatch still stands
    await waitFor(() => { expect(app.fake.loads).toBeGreaterThan(loadsBefore); });
    await waitFor(() => { expect(screen.getByRole('button', { name: 'Продолжить' })).toBeTruthy(); });
    expect(screen.queryByText(/Если на почту пришло письмо со ссылкой/)).toBeNull();
    // T-460: the same person signing up twice with different passwords gets the same answer, so the text names both causes
    expect(screen.getByText(/не совпал с сохранённым/).textContent).toContain('вы сами с другим паролем или кто-то другой');
  });

  it('email code: a lost answer without a password sent is the plain "set a new password" notice', async () => {
    rememberPendingEmail('you@company.io');
    const app = await renderProbe(<VerifyEmailView source={createFakeAuthSource({ failWith: boom })} />, { path: '/probe', fake: { signedOut: true } });
    app.fake.state = { ...app.fake.state, signedOut: false };
    await pasteCode('482913');
    expect(await screen.findByText(/Пароль нужно задать заново/)).toBeTruthy();
    expect(path(app)).toBe('/probe');
  });
});

describe('reset link fragment and sign-up password (T-164)', () => {
  const resetCalls = (source: ReturnType<typeof createFakeAuthSource>): string[] => source.state.calls.filter((c) => c.startsWith('reset'));

  it('reads the token from #token=, strips it from the browser history before the page renders, and sends it on submit', async () => {
    window.history.replaceState(null, '', '/reset-password#token=demo');
    const source = createFakeAuthSource();
    const original = source.resetPassword.bind(source);
    const sent: string[] = [];
    const hashAtRequest: string[] = [];
    source.resetPassword = (payload, key, signal) => { sent.push(payload.token); hashAtRequest.push(window.location.hash); return original(payload, key, signal); };
    const app = await renderProbe(<ResetPasswordView source={source} />, { path: '/probe#token=demo' });
    await screen.findByLabelText(/^Пароль/);
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain('token');
    await waitFor(() => { expect(app.app.router.state.location.href).not.toContain('token'); });
    fireEvent.change(input(/^Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/Ещё раз/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    await screen.findByRole('heading', { name: 'Пароль обновлён' });
    expect(sent).toEqual(['demo']);
    expect(hashAtRequest).toEqual(['']);
  });

  it('an old ?token= link is shown as expired and is never sent to the server', async () => {
    const source = createFakeAuthSource();
    const app = await renderProbe(<ResetPasswordView source={source} />, { path: '/probe?token=old-secret' });
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Запросить новую' })).toBeTruthy();
    await waitFor(() => { expect(app.app.router.state.location.href).not.toContain('old-secret'); });
    expect(screen.getByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    expect(resetCalls(source)).toEqual([]);
    expect(screen.queryByLabelText(/^Пароль/)).toBeNull();
  });

  it('an empty or oversized fragment token counts as no token', async () => {
    await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />, { path: `/probe#token=${'a'.repeat(513)}` });
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
    cleanup();
    await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />, { path: '/probe#token=%20' });
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
  });

  it('verify-email sends the sign-up password, and the person goes on', async () => {
    rememberPendingEmail('you@company.io');
    rememberPendingSignupPassword('You@Company.io', SECRET_PASSWORD);
    const source = createFakeAuthSource();
    const original = source.verifyEmail.bind(source);
    const bodies: unknown[] = [];
    source.verifyEmail = (payload, key, signal) => { bodies.push(payload); return original(payload, key, signal); };
    const app = await renderProbe(<VerifyEmailView source={source} />, { path: '/probe?next=%2Fservices' });
    await pasteCode('482913');
    await waitFor(() => { expect(path(app)).toBe('/services'); });
    expect(bodies).toEqual([{ email: 'you@company.io', code: '482913', password: SECRET_PASSWORD }]);
    expect(readPendingSignupPassword('you@company.io')).toBeNull();
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(SECRET_PASSWORD);
  });

  it('without the password (reload) the body has none and the person is told to set a new one', async () => {
    rememberPendingEmail('you@company.io');
    const source = createFakeAuthSource();
    const original = source.verifyEmail.bind(source);
    const bodies: object[] = [];
    source.verifyEmail = (payload, key, signal) => { bodies.push(payload); return original(payload, key, signal); };
    const app = await renderProbe(<VerifyEmailView source={source} />, { path: '/probe?next=%2Fservices' });
    await pasteCode('482913');
    expect(await screen.findByRole('heading', { name: 'Почта подтверждена' })).toBeTruthy();
    expect(screen.getByText(/Пароль нужно задать заново/)).toBeTruthy();
    expect(bodies).toHaveLength(1);
    expect('password' in (bodies[0] ?? {})).toBe(false);
    expect(path(app)).toBe('/probe');
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить' }));
    await waitFor(() => { expect(path(app)).toBe('/services'); });
  });

  it('a password that was sent but not kept (someone else signed up first) is shown, not passed over (T-205)', async () => {
    rememberPendingEmail('you@company.io');
    rememberPendingSignupPassword('you@company.io', SECRET_PASSWORD);
    const source = createFakeAuthSource({ signupPasswordMatches: false });
    const bodies: object[] = [];
    const original = source.verifyEmail.bind(source);
    source.verifyEmail = (payload, key, signal) => { bodies.push(payload); return original(payload, key, signal); };
    const app = await renderProbe(<VerifyEmailView source={source} />, { path: '/probe?next=%2Fservices' });
    await pasteCode('482913');
    expect(await screen.findByRole('heading', { name: 'Почта подтверждена' })).toBeTruthy();
    expect(screen.getByText(/не совпал с сохранённым/)).toBeTruthy();
    expect(screen.queryByText(/Пароль нужно задать заново/)).toBeNull();
    expect(bodies).toEqual([{ email: 'you@company.io', code: '482913', password: SECRET_PASSWORD }]);
    expect(path(app)).toBe('/probe');
    expect(readPendingSignupPassword('you@company.io')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Продолжить' }));
    await waitFor(() => { expect(path(app)).toBe('/services'); });
  });

  it('an answer that does not say (a server before T-205): with a password sent the page cannot tell and says so', async () => {
    rememberPendingEmail('you@company.io');
    rememberPendingSignupPassword('you@company.io', SECRET_PASSWORD);
    const app = await renderProbe(<VerifyEmailView source={createFakeAuthSource({ signupPasswordMatches: 'unsaid' })} />, { path: '/probe' });
    await pasteCode('482913');
    expect(await screen.findByText(/Если на почту пришло письмо со ссылкой/)).toBeTruthy();
    expect(path(app)).toBe('/probe');
    cleanup();
    // without a password sent the server always clears it: the plain notice
    rememberPendingEmail('you@company.io');
    await renderProbe(<VerifyEmailView source={createFakeAuthSource({ signupPasswordMatches: 'unsaid' })} />, { path: '/probe' });
    await pasteCode('482913');
    expect(await screen.findByText(/Пароль нужно задать заново/)).toBeTruthy();
  });

  it('the stored password of another address is not sent', async () => {
    rememberPendingEmail('you@company.io');
    rememberPendingSignupPassword('other@company.io', SECRET_PASSWORD);
    const source = createFakeAuthSource();
    const bodies: object[] = [];
    const original = source.verifyEmail.bind(source);
    source.verifyEmail = (payload, key, signal) => { bodies.push(payload); return original(payload, key, signal); };
    await renderProbe(<VerifyEmailView source={source} />, { path: '/probe' });
    await pasteCode('482913');
    await screen.findByRole('heading', { name: 'Почта подтверждена' });
    expect(bodies).toHaveLength(1);
    expect('password' in (bodies[0] ?? {})).toBe(false);
  });

  it('the password is not sent after the address was edited on the code screen', async () => {
    rememberPendingEmail('you@company.io');
    rememberPendingSignupPassword('you@company.io', SECRET_PASSWORD);
    const source = createFakeAuthSource();
    const bodies: object[] = [];
    const original = source.verifyEmail.bind(source);
    source.verifyEmail = (payload, key, signal) => {
      bodies.push(payload);
      if (bodies.length === 1) return Promise.reject(new ApiError({ code: 'validation_failed', status: 422, message: 'bad address', field: 'body.email' }));
      return original(payload, key, signal);
    };
    await renderProbe(<VerifyEmailView source={source} />, { path: '/probe' });
    await pasteCode('482913');
    fireEvent.change(await screen.findByLabelText(/Рабочая почта|Почта/), { target: { value: 'other@company.io' } });
    await pasteCode('482913');
    await screen.findByRole('heading', { name: 'Почта подтверждена' });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ password: SECRET_PASSWORD });
    expect('password' in (bodies[1] ?? {})).toBe(false);
  });

  it('a token captured by a render that never committed is reused only on the same history entry', () => {
    window.history.replaceState(null, '', '/reset-password#token=demo');
    expect(captureResetToken('', 'entry-1')).toBe('demo');
    expect(window.location.hash).toBe('');
    // a second run of the same mount (StrictMode) finds the stripped address and still gets the token
    expect(captureResetToken('', 'entry-1')).toBe('demo');
    // a later visit to another entry without a fragment gets nothing
    expect(captureResetToken('', 'entry-2')).toBeNull();
    expect(captureResetToken('', undefined)).toBeNull();
    dropResetToken();
    expect(captureResetToken('', 'entry-1')).toBeNull();
  });

  it('a later visit without a fragment does not get the token of an earlier one', async () => {
    window.history.replaceState(null, '', '/reset-password#token=demo');
    const first = await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />, { path: '/probe#token=demo' });
    await screen.findByLabelText(/^Пароль/);
    first.unmount();
    await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />, { path: '/probe' });
    expect(await screen.findByRole('heading', { name: 'Ссылка больше не работает' })).toBeTruthy();
  });

  it('leaving the code screen drops the password from memory', async () => {
    rememberPendingEmail('you@company.io');
    rememberPendingSignupPassword('you@company.io', SECRET_PASSWORD);
    await renderProbe(<VerifyEmailView source={createFakeAuthSource()} />, { path: '/probe' });
    await screen.findByRole('heading', { name: 'Проверьте почту' });
    cleanup();
    expect(readPendingSignupPassword('you@company.io')).toBeNull();
  });
});

describe('the T-162 auth contract', () => {
  it('sign-in sends remember: false by default and true once the box is ticked', async () => {
    const source = createFakeAuthSource();
    await renderProbe(<LoginView source={source} />);
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(source.state.logins).toHaveLength(1); });
    expect(source.state.logins[0]?.remember).toBe(false);
    cleanup();

    const second = createFakeAuthSource();
    await renderProbe(<LoginView source={second} />);
    const form = await fillLogin();
    fireEvent.click(form.getByRole('checkbox', { name: 'Запомнить на 30 дней' }));
    fireEvent.click(form.getByRole('button', { name: 'Войти' }));
    await waitFor(() => { expect(second.state.logins).toHaveLength(1); });
    expect(second.state.logins[0]?.remember).toBe(true);
  });

  it('the tries left after a wrong code come from the header: 1, 5 and 0 are shown in their plural form', async () => {
    const left = { value: '1' };
    const source = createFakeAuthSource({ mfaRequired: true });
    source.submitMfa = () => Promise.reject(new FakeMfaRejected({ code: 'invalid_code', status: 400, message: 'invalid code' }, left.value));
    await renderProbe(<LoginView source={source} />);
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    await screen.findByRole('heading', { name: 'Код подтверждения' });
    await pasteCode('111111');
    await screen.findByText(/Осталась 1 попытка\./);
    left.value = '5';
    await pasteCode('111111');
    await screen.findByText(/Осталось 5 попыток\./);
    left.value = '0';
    await pasteCode('111111');
    await screen.findByText(/Осталось 0 попыток\./);
  });

  it.each(['abc', '', '-1', '4.5', '1e1', '99', '007', '3 4', '1000000'])('a malformed header %j shows no tries left', async (value) => {
    const source = createFakeAuthSource({ mfaRequired: true });
    source.submitMfa = () => Promise.reject(new FakeMfaRejected({ code: 'invalid_code', status: 400, message: 'invalid code' }, value));
    await renderProbe(<LoginView source={source} />);
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    await screen.findByRole('heading', { name: 'Код подтверждения' });
    await pasteCode('111111');
    await screen.findByText(/Неверный код/);
    expect(screen.queryByText(/Осталось|Осталась/)).toBeNull();
  });

  it('a wrong code without the header (or on another error) shows no tries left', async () => {
    const source = createFakeAuthSource({ mfaRequired: true });
    source.submitMfa = () => Promise.reject(new ApiError({ code: 'invalid_code', status: 400, message: 'invalid code (3 attempts left)' }));
    await renderProbe(<LoginView source={source} />);
    fireEvent.click((await fillLogin()).getByRole('button', { name: 'Войти' }));
    await screen.findByRole('heading', { name: 'Код подтверждения' });
    await pasteCode('111111');
    await screen.findByText(/Неверный код/);
    expect(screen.queryByText(/Осталось|Осталась|3/)).toBeNull();
  });

  it('the backup code field shows the tries left too', async () => {
    const source = createFakeAuthSource({ mfaRequired: true });
    fireEvent.click((await (async () => { await renderProbe(<LoginView source={source} />); return fillLogin(); })()).getByRole('button', { name: 'Войти' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Войти резервным кодом' }));
    fireEvent.change(input(/Резервный код/), { target: { value: 'WRONG-CODE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
    await screen.findByText(/Осталось 4 попытки\./);
  });

  async function callback(options: FakeAuthOptions, search = '') {
    markOAuthPending('github');
    const source = createFakeAuthSource(options);
    const app = await renderProbe(<OAuthCallbackView source={source} provider="github" />, { path: `/probe?code=c&state=s${search}` });
    await waitFor(() => { expect(source.state.calls.filter((c) => c.startsWith('oauth:'))).toHaveLength(1); });
    return app;
  }

  it('the OAuth callback follows the safe `next` of its answer', async () => {
    // the pages of the test app may drop a query they do not know, so the target given to the router is asserted, query included
    const app = await callback({ oauthNext: '/incidents?tab=open', delayMs: 150 });
    const navigate = vi.spyOn(app.app.router, 'navigate');
    await waitFor(() => { expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ href: '/incidents?tab=open' })); });
    await waitFor(() => { expect(path(app)).toBe('/incidents'); });
  });

  it('the `next` of the answer wins over the one of the address', async () => {
    const app = await callback({ oauthNext: '/incidents' }, '&next=%2Fservices');
    await waitFor(() => { expect(path(app)).toBe('/incidents'); });
  });

  it.each(['//evil.test/x', 'https://evil.test/', '/\\evil.test', '/ok\nx', 'javascript:alert(1)', 'incidents', '/.//evil.test'])('an unsafe `next` %j of the answer is ignored', async (next) => {
    const app = await callback({ oauthNext: next });
    await waitFor(() => { expect(path(app)).not.toBe('/probe'); });
    expect(app.app.router.state.location.href).not.toContain('evil');
    expect(path(app)).toBe('/');
  });

  it('an unsafe `next` of the answer falls back to the safe one of the address', async () => {
    const app = await callback({ oauthNext: '//evil.test/x' }, '&next=%2Fservices');
    await waitFor(() => { expect(path(app)).toBe('/services'); });
  });

  it('the `next` of the answer survives the second factor', async () => {
    const app = await callback({ oauthNext: '/incidents', mfaRequired: true });
    await screen.findByRole('heading', { name: 'Код подтверждения' });
    await pasteCode('482913');
    await waitFor(() => { expect(path(app)).toBe('/incidents'); });
  });
});
