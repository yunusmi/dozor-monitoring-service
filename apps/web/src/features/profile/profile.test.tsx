import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, parseShift, readPrefs, shouldNotify, writePrefs, type DesktopDecisionInput } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { createFakeDesktopApi, createFakeProfileSource, SAMPLE_ME, type FakeDesktop, type FakeOptions } from './fake';
import { ProfileView } from './ProfilePage';
import { PAIRING_MAX_MS, PAIRING_TTL_MS, pairingDeadline, parseMe, parsePairing, parseRules } from './source';

const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function mount(options: FakeOptions = {}, desktop: FakeDesktop = createFakeDesktopApi('default'), role: RoleOptions = OWNER) {
  const source = createFakeProfileSource(SAMPLE_ME, options);
  const app = await renderProbe(<ProfileView source={source} desktop={desktop} />, role);
  return { source, desktop, app };
}

describe('X1 profile', () => {
  it('shows the account, the personal rules, language and time zone (Russian)', async () => {
    await mount();
    expect(await screen.findByRole('heading', { level: 1, name: 'Мой профиль' })).toBeTruthy();
    expect(screen.getAllByText('you@padelapp.example').length).toBeGreaterThan(0);
    const section = await screen.findByRole('region', { name: 'Мои правила оповещения' });
    const rules = await within(section).findByRole('list');
    expect(within(rules).getAllByText('Push сразу')).toHaveLength(2);
    expect(within(rules).getByText('Telegram через 2 мин')).toBeTruthy();
    expect(within(rules).getByText('тишина 23:00–07:00')).toBeTruthy();
    expect(screen.getByLabelText<HTMLSelectElement>('Часовой пояс').value).toBe('Europe/Moscow');
    expect(screen.getByLabelText<HTMLSelectElement>('Язык').value).toBe('ru');
  });

  it('links the sign-in pages (A3-A6 have no menu entry): two-factor authentication and sessions', async () => {
    await mount();
    const nav = await screen.findByRole('navigation', { name: 'Вход в аккаунт' });
    expect(within(nav).getByRole('link', { name: 'Двухфакторная защита' }).getAttribute('href')).toBe('/settings/security');
    expect(within(nav).getByRole('link', { name: 'Сессии и устройства' }).getAttribute('href')).toBe('/settings/sessions');
    // the old text pointed to a «Сеансы» entry of a menu that no longer has it
    expect(screen.queryByText(/«Сеансы» в настройках безопасности/)).toBeNull();
  });

  it('the sign-in links in English', async () => {
    await mount({}, createFakeDesktopApi(), { ...OWNER, locale: 'en' });
    const nav = await screen.findByRole('navigation', { name: 'Signing in' });
    expect(within(nav).getByRole('link', { name: 'Two-factor authentication' })).toBeTruthy();
    expect(within(nav).getByRole('link', { name: 'Sessions and devices' })).toBeTruthy();
  });

  it('English when the person speaks English', async () => {
    await mount({}, createFakeDesktopApi(), { ...OWNER, locale: 'en' });
    expect(await screen.findByRole('heading', { level: 1, name: 'My profile' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show the QR code' })).toBeTruthy();
  });

  it('says so when the profile does not load and retries', async () => {
    let broken = true;
    await mount({ fail: (a) => (a === 'me' && broken ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    const retry = await screen.findByRole('button', { name: /Повторить|Попробовать/ }, { timeout: 4000 });
    broken = false;
    fireEvent.click(retry);
    expect(await screen.findByRole('heading', { level: 1, name: 'Мой профиль' })).toBeTruthy();
  });

  it('a failing rules call leaves the rest of the page working', async () => {
    await mount({ fail: (a) => (a === 'rules' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    expect(await screen.findByText('Правила не загрузились.', {}, { timeout: 4000 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Показать QR-код' })).toBeTruthy();
  });

  it('empty rules: a quiet line', async () => {
    await mount({ rules: [] });
    expect(await screen.findByText('Правил пока нет: оповещения идут по правилам компании.')).toBeTruthy();
  });

  it('saves the time zone and the language; the page switches language', async () => {
    const { source } = await mount();
    fireEvent.change(await screen.findByLabelText('Часовой пояс'), { target: { value: 'Europe/Berlin' } });
    fireEvent.change(screen.getByLabelText('Язык'), { target: { value: 'en' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'My profile' })).toBeTruthy();
    expect(source.calls).toContain('update');
    expect(screen.getByLabelText<HTMLSelectElement>('Time zone').value).toBe('Europe/Berlin');
  });

  it('an unknown outcome says "may already be saved" and reloads the profile', async () => {
    const { source } = await mount({ fail: (a) => (a === 'update' ? Object.assign(new Error('t'), { name: 'TimeoutError', mayHaveBeenApplied: true }) : null) });
    fireEvent.change(await screen.findByLabelText('Часовой пояс'), { target: { value: 'Europe/Berlin' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText(/могли уже сохраниться/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.filter((c) => c === 'me').length).toBeGreaterThan(1); });
  });

  it('a name over 120 characters is refused before any call', async () => {
    const { source } = await mount();
    fireEvent.change(await screen.findByLabelText('Имя'), { target: { value: 'я'.repeat(121) } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Имя длиннее 120 символов.')).toBeTruthy();
    expect(source.calls).not.toContain('update');
  });
});

describe('the saved state survives the refresh of the profile', () => {
  it('keeps "Профиль сохранён." after a successful save', async () => {
    await mount();
    fireEvent.change(await screen.findByLabelText('Часовой пояс'), { target: { value: 'Europe/Berlin' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByText('Профиль сохранён.', { selector: '[role="status"]' })).toBeTruthy();
  });

  it('an unknown outcome that did apply: the banner stays and the language follows the refetched profile', async () => {
    const real = createFakeProfileSource(SAMPLE_ME);
    let lost = true;
    const source = {
      ...real,
      updateMe: async (patch: Parameters<typeof real.updateMe>[0]) => {
        const next = await real.updateMe(patch);
        if (lost) { lost = false; throw Object.assign(new Error('t'), { name: 'TimeoutError', mayHaveBeenApplied: true }); }
        return next;
      },
    };
    await renderProbe(<ProfileView source={source} desktop={createFakeDesktopApi()} />, OWNER);
    fireEvent.change(await screen.findByLabelText('Язык'), { target: { value: 'en' } });
    fireEvent.click(screen.getByRole('button', { name: 'Сохранить' }));
    expect(await screen.findByRole('heading', { level: 1, name: 'My profile' })).toBeTruthy();
    expect(screen.getByText(/may already be saved/)).toBeTruthy();
  });
});

describe('a refetch of the profile (T-066 review)', () => {
  it('overwrites only the fields the person has not edited: an edited one keeps what was typed', async () => {
    const { source, app } = await mount();
    fireEvent.change(await screen.findByLabelText('Часовой пояс'), { target: { value: 'Europe/Berlin' } });
    // another tab (or the server after an unknown outcome) changed the stored name AND the time zone
    await source.updateMe({ name: 'Анна Новая', timezone: 'Asia/Vladivostok' });
    await app.app.queryClient.invalidateQueries();
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('Имя').value).toBe('Анна Новая'); });
    expect(screen.getByLabelText<HTMLSelectElement>('Часовой пояс').value).toBe('Europe/Berlin');
    expect(screen.getByLabelText<HTMLSelectElement>('Язык').value).toBe('ru');
  });

  it('a field edited back to the stored value is not dirty and follows the next refetch', async () => {
    const { source, app } = await mount();
    const name = await screen.findByLabelText<HTMLInputElement>('Имя');
    fireEvent.change(name, { target: { value: 'черновик' } });
    fireEvent.change(name, { target: { value: SAMPLE_ME.name ?? '' } });
    await source.updateMe({ name: 'Анна Новая' });
    await app.app.queryClient.invalidateQueries();
    await waitFor(() => { expect(screen.getByLabelText<HTMLInputElement>('Имя').value).toBe('Анна Новая'); });
  });
});

describe('the route', () => {
  it('is for any signed-in person, has no menu entry (T-344: the shell links "Мой профиль") and a palette command', async () => {
    const feature = (await import('./feature')).default;
    expect(feature.id).toBe('profile');
    expect(feature.routes?.map((r) => [r.path, r.access.kind])).toEqual([['/profile', 'signed-in']]);
    expect(feature.navigation).toBeUndefined();
    expect(feature.commands?.map((c) => c.action)).toEqual([{ kind: 'navigate', to: '/profile' }]);
    // one name for the profile everywhere: the page title «Мой профиль», as the shell link says
    expect(feature.commands?.map((c) => c.label)).toEqual([{ ns: 'profile', key: 'title' }]);
  });
});

describe('QR pairing', () => {
  const PAYLOAD = /FAKEPAIR/;

  async function show() {
    const m = await mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Показать QR-код' }));
    const qr = await screen.findByRole('img', { name: 'QR-код для входа в приложение на телефоне' });
    return { ...m, qr };
  }

  it('draws black on white and never writes the token into the page or the stores', async () => {
    const { app, qr } = await show();
    // the kit renderer: black on white with the quiet zone, whatever the theme
    expect(qr.getAttribute('class')).toContain('dz-qr');
    expect(qr.querySelector('rect')?.getAttribute('fill')).toBe('#fff');
    expect(qr.querySelector('path')?.getAttribute('fill')).toBe('#000');
    expect(qr.querySelector('path')?.getAttribute('d')?.startsWith('M4 4h1v1h-1z')).toBe(true);
    const everything = [
      document.body.innerHTML,
      document.title,
      JSON.stringify({ ...localStorage }),
      JSON.stringify({ ...sessionStorage }),
      window.location.href,
      ...app.app.queryClient.getQueryCache().getAll().map((q) => JSON.stringify(q.state.data)),
      ...app.app.queryClient.getMutationCache().getAll().map((m) => JSON.stringify(m.state.data)),
    ].join('\n');
    expect(everything).not.toMatch(PAYLOAD);
    expect(screen.getByText(/Код действует до/)).toBeTruthy();
  });

  it('hides the code on request and asks the server again for a new one', async () => {
    const { source } = await show();
    fireEvent.click(screen.getByRole('button', { name: 'Скрыть' }));
    expect(screen.queryByRole('img', { name: /QR-код/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Показать QR-код' }));
    await screen.findByRole('img', { name: /QR-код/ });
    expect(source.pairings()).toBe(2);
  });

  it('erases the code when it expires', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await show();
    await vi.advanceTimersByTimeAsync(PAIRING_TTL_MS + 1000);
    await waitFor(() => { expect(screen.queryByRole('img', { name: /QR-код/ })).toBeNull(); });
    expect(screen.getByText('Код истёк и стёрт. Покажите новый.')).toBeTruthy();
    expect(document.body.innerHTML).not.toMatch(PAYLOAD);
  });

  it('a refusal is explained and nothing is drawn', async () => {
    await mount({ fail: (a) => (a === 'pairing' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) });
    fireEvent.click(await screen.findByRole('button', { name: 'Показать QR-код' }));
    expect(await screen.findByText('Не получилось получить код. Попробуйте ещё раз.')).toBeTruthy();
    expect(screen.queryByRole('img', { name: /QR-код/ })).toBeNull();
  });

  it('shows the expiry the server sent and erases the code at that time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
    const expiresAt = Date.parse('2026-12-05T10:02:00Z');
    await mount({ pairingExpiresAt: () => expiresAt });
    fireEvent.click(await screen.findByRole('button', { name: 'Показать QR-код' }));
    await screen.findByRole('img', { name: /QR-код/ });
    expect(screen.getByText(/Код действует до \d{1,2}:\d{2}/)).toBeTruthy();
    // earlier than the 5 minute fallback would have erased it
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1000);
    await waitFor(() => { expect(screen.queryByRole('img', { name: /QR-код/ })).toBeNull(); });
    expect(screen.getByText('Код истёк и стёрт. Покажите новый.')).toBeTruthy();
  });

  it('a client clock that runs fast (expires_at already past for it) still shows the code, for the 5 minute fallback', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mount({ pairingExpiresAt: () => Date.now() - 3 * 60_000 });
    fireEvent.click(await screen.findByRole('button', { name: 'Показать QR-код' }));
    await screen.findByRole('img', { name: /QR-код/ });
    await vi.advanceTimersByTimeAsync(PAIRING_TTL_MS - 5000);
    expect(screen.getByRole('img', { name: /QR-код/ })).toBeTruthy();
    await vi.advanceTimersByTimeAsync(10_000);
    await waitFor(() => { expect(screen.queryByRole('img', { name: /QR-код/ })).toBeNull(); });
    expect(screen.getByText('Код истёк и стёрт. Покажите новый.')).toBeTruthy();
  });

  it('a client clock that runs slow (expires_at far ahead) erases the code after the server life, not later', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mount({ pairingExpiresAt: () => Date.now() + 60 * 60_000 });
    fireEvent.click(await screen.findByRole('button', { name: 'Показать QR-код' }));
    await screen.findByRole('img', { name: /QR-код/ });
    await vi.advanceTimersByTimeAsync(PAIRING_MAX_MS - 5000);
    expect(screen.getByRole('img', { name: /QR-код/ })).toBeTruthy();
    await vi.advanceTimersByTimeAsync(10_000);
    await waitFor(() => { expect(screen.queryByRole('img', { name: /QR-код/ })).toBeNull(); });
  });

  it('the code is gone from the page after leaving it', async () => {
    const { app } = await show();
    app.unmount();
    expect(document.body.innerHTML).not.toMatch(PAYLOAD);
  });
});

describe('M13 desktop notifications', () => {
  const toggle = () => screen.findByRole('switch', { name: 'Уведомления на этом компьютере' });

  it('never asks the browser before a click', async () => {
    const desktop = createFakeDesktopApi('default');
    await mount({}, desktop);
    await toggle();
    expect(desktop.requests).toBe(0);
  });

  it('asks on the click, then turns on and shows a test notification', async () => {
    const desktop = createFakeDesktopApi('default');
    await mount({}, desktop);
    fireEvent.click(await toggle());
    await waitFor(() => { expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'); });
    expect(desktop.requests).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Показать пробное уведомление' }));
    expect(desktop.shown).toHaveLength(1);
    expect(readPrefs(SAMPLE_ME.id, Date.now()).enabled).toBe(true);
  });

  it('"denied" is explained and the switch stays off', async () => {
    const desktop = createFakeDesktopApi('default');
    desktop.answer = 'denied';
    await mount({}, desktop);
    fireEvent.click(await toggle());
    expect(await screen.findByText(/Браузер запретил уведомления/)).toBeTruthy();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole<HTMLButtonElement>('switch').disabled).toBe(true);
    expect(readPrefs(SAMPLE_ME.id, Date.now()).enabled).toBe(false);
  });

  it('a browser without notifications says so', async () => {
    await mount({}, createFakeDesktopApi('unsupported'));
    expect(await screen.findByText('Этот браузер не умеет показывать уведомления.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('switch').disabled).toBe(true);
  });

  const turnedOn = (): void => { writePrefs(SAMPLE_ME.id, { enabled: true, snoozedUntil: null }); };

  it('tells that it is the persons shift, without promising delivery now', async () => {
    turnedOn();
    await mount({}, createFakeDesktopApi('granted'));
    expect(await screen.findByText(/Сейчас ваша смена, до .*Уведомления будут приходить в вашу смену\./)).toBeTruthy();
  });

  it('does not ask for the shift while the switch is off', async () => {
    const { source } = await mount();
    await toggle();
    expect(source.calls).not.toContain('shift');
  });

  it('tells when it is not the persons shift', async () => {
    turnedOn();
    await mount({ shift: { onShift: false, until: null } }, createFakeDesktopApi('granted'));
    expect(await screen.findByText('Сейчас не ваша смена: уведомления молчат.')).toBeTruthy();
  });

  it('an unknown shift is silent, not "on shift"', async () => {
    turnedOn();
    await mount({ fail: (a) => (a === 'shift' ? new ApiError({ code: 'internal', status: 500, message: 'x' }) : null) }, createFakeDesktopApi('granted'));
    expect(await screen.findByText(/Не удалось узнать, ваша ли смена/, {}, { timeout: 4000 })).toBeTruthy();
  });

  it('snooze is shown and can be cancelled; it says critical ones still arrive', async () => {
    const desktop = createFakeDesktopApi('granted');
    writePrefs(SAMPLE_ME.id, { enabled: true, snoozedUntil: null });
    await mount({}, desktop);
    await toggle();
    expect(screen.getByText('В этом браузере заглушает только некритичные уведомления. Критичные не заглушаются.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'На 1 час' }));
    expect(await screen.findByText(/Некритичные молчат до/)).toBeTruthy();
    expect(readPrefs(SAMPLE_ME.id, Date.now()).snoozedUntil).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Снять отсрочку' }));
    expect(screen.queryByText(/Некритичные молчат до/)).toBeNull();
  });
});

describe('shouldNotify', () => {
  const base: DesktopDecisionInput = { enabled: true, permission: 'granted', onShift: true, severity: 'warning', snoozedUntil: null, now: 1000 };
  it('passes only when everything holds', () => {
    expect(shouldNotify(base)).toBe(true);
    expect(shouldNotify({ ...base, enabled: false })).toBe(false);
    expect(shouldNotify({ ...base, permission: 'default' })).toBe(false);
    expect(shouldNotify({ ...base, permission: 'denied' })).toBe(false);
    expect(shouldNotify({ ...base, permission: 'unsupported' })).toBe(false);
  });
  it('is silent off shift, also for critical', () => {
    expect(shouldNotify({ ...base, onShift: false })).toBe(false);
    expect(shouldNotify({ ...base, onShift: false, severity: 'critical' })).toBe(false);
  });
  it('a snooze mutes only non-critical (Q-40) and ends on time', () => {
    expect(shouldNotify({ ...base, snoozedUntil: 5000 })).toBe(false);
    expect(shouldNotify({ ...base, snoozedUntil: 5000, severity: 'critical' })).toBe(true);
    expect(shouldNotify({ ...base, snoozedUntil: 1000 })).toBe(true);
  });
  it('stored choices: garbage and an old snooze are ignored', () => {
    localStorage.setItem('dozor.desktop.u', '{bad');
    expect(readPrefs('u', 1)).toEqual({ enabled: false, snoozedUntil: null });
    writePrefs('u', { enabled: true, snoozedUntil: 10 });
    expect(readPrefs('u', 20)).toEqual({ enabled: true, snoozedUntil: null });
  });
});

describe('source parsing', () => {
  it('reads the account, tolerates an unknown language', () => {
    const me = parseMe({ id: '3f2b8c3e-7d3a-4c51-9a86-0d2f5f5e9b11', email: 'a@b.example', name: null, locale: 'de', timezone: 'UTC', mfa_enabled: false, created_at: '2026-12-01T00:00:00Z' });
    expect(me.locale).toBe('ru');
    expect(() => parseMe({})).toThrow();
  });
  it('the shift fails closed', () => {
    expect(parseShift(null)).toEqual({ onShift: false, until: null });
    expect(parseShift({ on_shift: 'yes' })).toEqual({ onShift: false, until: null });
    expect(parseShift({ on_shift: true, until: 'garbage' })).toEqual({ onShift: true, until: null });
  });
  it('rules: unreadable rows are skipped, a non-list is an error', () => {
    expect(parseRules({ rules: [{ nonsense: 1 }] })).toEqual({ rules: [], recovery: null, unreadable: 1 });
    expect(() => parseRules({})).toThrow();
  });
  it('the pairing expiry: `expires_at` is read, garbage and absence mean the fallback, a far future is cut', () => {
    const at = Date.parse('2026-12-05T10:00:00Z');
    expect(parsePairing({ qr_payload: 'x', expires_at: '2026-12-05T10:02:00Z' }).expiresAt).toBe(at + 120_000);
    expect(parsePairing({ qr_payload: 'x', expires_at: 'garbage' }).expiresAt).toBeNull();
    expect(pairingDeadline({ payload: 'x', expiresAt: null }, at)).toBe(at + PAIRING_TTL_MS);
    expect(pairingDeadline({ payload: 'x', expiresAt: at + 60_000 }, at)).toBe(at + 60_000);
    expect(pairingDeadline({ payload: 'x', expiresAt: at - 1 }, at)).toBe(at + PAIRING_TTL_MS);
    expect(pairingDeadline({ payload: 'x', expiresAt: at }, at)).toBe(at + PAIRING_TTL_MS);
    expect(pairingDeadline({ payload: 'x', expiresAt: at + PAIRING_MAX_MS }, at)).toBe(at + PAIRING_MAX_MS);
    expect(pairingDeadline({ payload: 'x', expiresAt: at + 10 * PAIRING_MAX_MS }, at)).toBe(at + PAIRING_MAX_MS);
  });
  it('the pairing answer must carry a payload', () => {
    expect(parsePairing({ qr_payload: 'x' })).toEqual({ payload: 'x', expiresAt: null });
    expect(() => parsePairing({})).toThrow();
  });
});
