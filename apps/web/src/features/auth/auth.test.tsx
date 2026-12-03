import type { BoundFunctions, queries } from '@testing-library/dom';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { ForgotPasswordView } from './ForgotPasswordPage';
import { InviteAcceptView } from './InviteAcceptPage';
import { LoginView } from './LoginPage';
import { OAuthCallbackView } from './OAuthCallbackPage';
import { QrCodeSvg } from './QrCodeSvg';
import { ResetPasswordView } from './ResetPasswordPage';
import { SecurityView } from './SecurityPage';
import { SessionsView } from './SessionsPage';
import { VerifyEmailView } from './VerifyEmailPage';
import { renderProbe } from './auth.test-utils';
import { createFakeAuthSource, type FakeAuthOptions } from './fake';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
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
  fireEvent.change(form.getByLabelText(/Почта/), { target: { value: 'you@company.ru' } });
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

    fireEvent.change(email, { target: { value: 'you@company.ru' } });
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
    fireEvent.change(s.getByLabelText(/Рабочая почта/), { target: { value: 'you@company.ru' } });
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
    fireEvent.change(s.getByLabelText(/Рабочая почта/), { target: { value: 'you@company.ru' } });
    fireEvent.change(s.getByLabelText(/Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(s.getByRole('button', { name: 'Продолжить' }));
    await waitFor(() => { expect(path(app)).toBe('/verify-email'); });
    expect(app.app.router.state.location.search).toMatchObject({ email: 'you@company.ru', next: '/services' });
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
    expect((await screen.findByRole('alert')).textContent).toContain('Нет ответа от сервера');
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
    expect(screen.getByText(/Осталось 4 попытки/)).toBeTruthy();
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

  it('is in English when the session says so', async () => {
    const owner = snapshotWithRole('owner');
    await renderProbe(<LoginView source={createFakeAuthSource()} />, { fake: { snapshot: { ...owner, user: { ...owner.user, locale: 'en' } } } });
    expect(await screen.findByRole('heading', { name: 'Create an account' })).toBeTruthy();
  });
});

describe('email code (A1)', () => {
  const open = (options: FakeAuthOptions = {}, query = '?email=you%40company.ru') => {
    const source = createFakeAuthSource(options);
    return { source, page: renderProbe(<VerifyEmailView source={source} />, { path: `/probe${query}` }) };
  };

  it('a pasted code is submitted at once and signs the user in', async () => {
    const { source, page } = open({}, '?email=you%40company.ru&next=%2Fservices');
    const app = await page;
    await screen.findByRole('heading', { name: 'Проверьте почту' });
    expect(screen.getByText('you@company.ru')).toBeTruthy();
    await pasteCode('482913');
    await waitFor(() => { expect(path(app)).toBe('/services'); });
    expect(source.state.calls[0]).toBe('verifyEmail:you@company.ru');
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
    const { source, page } = open({}, '');
    await page;
    expect(await screen.findByLabelText(/Почта/)).toBeTruthy();
    expect(screen.getByText('Отправить ещё раз через 1:00')).toBeTruthy();
    await pasteCode('482913');
    await screen.findByText('Введите рабочую почту.');
    expect(document.activeElement).toBe(input(/Почта/));
    expect(source.state.calls).toEqual([]);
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
      fireEvent.change(await screen.findByLabelText(/Рабочая почта/), { target: { value: 'ghost@company.ru' } });
      fireEvent.click(screen.getByRole('button', { name: 'Отправить ссылку' }));
      await screen.findByText(/Если аккаунт с такой почтой существует/);
      cleanup();
    }
  });

  it('forgot: a failure is shown, an invalid address is stopped on the client', async () => {
    await renderProbe(<ForgotPasswordView source={createFakeAuthSource({ failWith: fail('rate_limited', 429) })} />);
    fireEvent.change(await screen.findByLabelText(/Рабочая почта/), { target: { value: 'ghost@company.ru' } });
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

  it('reset without a token says the link is invalid', async () => {
    await renderProbe(<ResetPasswordView source={createFakeAuthSource()} />);
    expect(await screen.findByRole('heading', { name: 'Ссылка недействительна' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Запросить новую ссылку' })).toBeTruthy();
  });

  it('reset checks length and the confirmation, then saves and leaves no password behind', async () => {
    const source = createFakeAuthSource();
    await renderProbe(<ResetPasswordView source={source} />, { path: '/probe?token=demo' });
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

  it('an expired token and a leaked password are explained and the fields are emptied', async () => {
    await renderProbe(<ResetPasswordView source={createFakeAuthSource({ failWith: fail('token_expired') })} />, { path: '/probe?token=old' });
    fireEvent.change(await screen.findByLabelText(/^Пароль/), { target: { value: SECRET_PASSWORD } });
    fireEvent.change(screen.getByLabelText(/Ещё раз/), { target: { value: SECRET_PASSWORD } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить пароль' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Срок действия ссылки истёк');
    expect(input(/^Пароль/).value).toBe('');
    cleanup();

    await renderProbe(<ResetPasswordView source={createFakeAuthSource({ failWith: fail('password_leaked') })} />, { path: '/probe?token=demo' });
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
    const app = await renderProbe(<InviteAcceptView source={source} />, { path: '/probe?token=demo' });
    expect(await screen.findByRole('status')).toBeTruthy();
    await screen.findByRole('button', { name: 'Присоединиться' });
    expect(screen.getByText('PadelApp')).toBeTruthy();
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

  it('a missing token and an unknown invitation each have a screen with a way out', async () => {
    await renderProbe(<InviteAcceptView source={createFakeAuthSource()} />);
    expect(await screen.findByRole('heading', { name: 'Приглашение недействительно' })).toBeTruthy();
    cleanup();

    await renderProbe(<InviteAcceptView source={createFakeAuthSource()} />, { path: '/probe?token=other' });
    expect(await screen.findByRole('heading', { name: 'Приглашение недействительно' })).toBeTruthy();
    expect(screen.getByText(/недействительна или уже использована/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Ко входу' })).toBeTruthy();
  });
});

describe('OAuth callback', () => {
  it('finishes the sign-in and goes to the safe address', async () => {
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

  it('a failed exchange is shown and can be retried', async () => {
    let failing = true;
    const source = createFakeAuthSource({ failWith: () => (failing ? new ApiError({ code: 'invalid_credentials', status: 401, message: 'x' }) : null) });
    await renderProbe(<OAuthCallbackView source={source} provider="google" />, { path: '/probe?code=abc&state=xyz' });
    expect((await screen.findByRole('alert')).textContent).toContain('Неверная почта или пароль');
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Повторить' }));
    await waitFor(() => { expect(source.state.calls.filter((c) => c.startsWith('oauth:'))).toHaveLength(2); });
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
    expect((await screen.findByRole('alert')).textContent).toContain('Не удалось выполнить запрос');
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Настроить 2FA' }));
    await screen.findByRole('img', { name: /QR-код/ });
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
    expect((await screen.findByRole('alert')).textContent).toContain('Не удалось выполнить запрос');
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
  it('draws the same modules for the same text and other ones for another, as an SVG with nothing active in it', async () => {
    const a = await renderProbe(<QrCodeSvg value="otpauth://totp/Dozor:a?secret=AAAA" label="qr" />);
    const d1 = (await screen.findByRole('img', { name: 'qr' })).querySelector('path')?.getAttribute('d');
    expect(d1?.length).toBeGreaterThan(100);
    a.unmount();
    const b = await renderProbe(<QrCodeSvg value="otpauth://totp/Dozor:a?secret=AAAA" label="qr" />);
    expect((await screen.findByRole('img', { name: 'qr' })).querySelector('path')?.getAttribute('d')).toBe(d1);
    b.unmount();
    await renderProbe(<QrCodeSvg value="otpauth://totp/Dozor:a?secret=BBBB" label="qr" />);
    const svg = await screen.findByRole('img', { name: 'qr' });
    expect(svg.querySelector('path')?.getAttribute('d')).not.toBe(d1);
    expect(svg.querySelector('script, foreignObject, image')).toBeNull();
  });
});
