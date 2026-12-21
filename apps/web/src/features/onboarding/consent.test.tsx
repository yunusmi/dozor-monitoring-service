// O4 consent to discovery and its subnet (T-412): off by default, the networks checked by the contract's own rule before anything is
// sent, and the install command of the answer is the one shown.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkError } from '../../app/api/errors';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { parseNetworks } from './contract';
import { createFakeOnboardingSource, type FakeOnboarding, type FakeOnboardingOptions } from './fake';
import { mountWizard, WITH_COMPANY } from './harness.test-utils';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const click = (el: HTMLElement): void => { fireEvent.click(el); };
const type = (el: HTMLElement, value: string): void => { fireEvent.change(el, { target: { value } }); };
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const anyString: string = expect.any(String) as string;
const consent = (): HTMLInputElement => screen.getByRole<HTMLInputElement>('checkbox', { name: 'Разрешить агенту поиск сервисов' });
const subnet = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(/Подсеть для поиска/);
const MOCKUP_LINE = 'Агент просканирует стандартные порты в указанной подсети — если разрешите';

async function agentStep(options: FakeOnboardingOptions = {}): Promise<FakeOnboarding> {
  const source = createFakeOnboardingSource(options);
  await mountWizard(source, WITH_COMPANY);
  await screen.findByRole('heading', { level: 1, name: 'Что будем проверять?' });
  click(button('Пропустить'));
  await screen.findByRole('heading', { level: 1, name: 'Подключите агента' });
  type(screen.getByLabelText(/Имя агента/), 'acme-dc-1');
  return source;
}

/** The text of the error under the subnet field, through its aria-describedby (what a screen reader reads). */
function described(el: HTMLElement): string {
  return (el.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' | ');
}

describe('O4 consent to discovery', () => {
  it('is off by default: no subnet field, the body has no consent, the command has no discovery', async () => {
    const source = await agentStep();
    expect(consent().checked).toBe(false);
    expect(screen.queryByLabelText(/Подсеть для поиска/)).toBeNull();
    click(button('Получить команду'));
    const code = await screen.findByLabelText('Команда установки');
    expect(source.bodies[0]).toEqual({ name: 'acme-dc-1', env_ids: [anyString] });
    expect(Object.keys(source.bodies[0] as object)).not.toContain('discovery');
    expect(code.textContent).not.toMatch(/DISCOVERY/);
  });

  it('allowed with a subnet: only those networks are sent and the command of the answer is shown', async () => {
    const source = await agentStep();
    click(consent());
    type(subnet(), ' 10.0.4.0/24,  192.168.1.0/28 10.0.4.0/24 ');
    click(button('Получить команду'));
    const code = await screen.findByLabelText('Команда установки');
    expect(source.bodies[0]).toEqual({ name: 'acme-dc-1', env_ids: [anyString], discovery: { cidrs: ['10.0.4.0/24', '192.168.1.0/28'] } });
    expect(code.textContent).toContain('DOZOR_DISCOVERY_CIDRS=10.0.4.0/24,192.168.1.0/28');
  });

  it('withdrawn after typing: nothing about discovery is sent, even a list that was wrong', async () => {
    const source = await agentStep();
    click(consent());
    type(subnet(), '8.8.8.0/24');
    click(consent());
    expect(screen.queryByLabelText(/Подсеть для поиска/)).toBeNull();
    click(button('Получить команду'));
    await screen.findByLabelText('Команда установки');
    expect(source.bodies[0]).toEqual({ name: 'acme-dc-1', env_ids: [anyString] });
  });

  it.each([
    ['empty', '', 'Укажите подсеть или снимите согласие'],
    ['host bits', '10.0.4.1/24', 'Не похоже на сеть IPv4 в формате CIDR: 10.0.4.1/24'],
    ['IPv6', 'fd00::/64', 'Не похоже на сеть IPv4 в формате CIDR: fd00::/64'],
    ['public', '10.0.4.0/24, 8.8.8.0/24', 'Только частные сети (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10): 8.8.8.0/24'],
    ['too large', '10.0.0.0/16', 'Слишком много адресов: 65536, можно не больше 4096. Укажите подсеть поменьше, например /24.'],
    ['4097 addresses', '10.0.0.0/20 10.1.0.0/32', 'Слишком много адресов: 4097, можно не больше 4096.'],
    ['101 networks', Array.from({ length: 101 }, (_, i) => `10.0.${String(i)}.0/30`).join(','), 'Не больше 100 сетей'],
    [
      '99 networks outside the default allow list',
      Array.from({ length: 99 }, (_, i) => `172.16.0.${String(i)}/32`).join(' '),
      'Сетей вне 10.0.0.0/8, 192.168.0.0/16 — 99, можно не больше 98: больше агент не примет в список доступных сетей.',
    ],
  ])('%s: refused before sending, the reason is said and read with the field', async (_name, value, message) => {
    const source = await agentStep();
    click(consent());
    type(subnet(), value);
    expect(subnet().getAttribute('aria-invalid')).toBeNull(); // nothing is shown before the first press
    click(button('Получить команду'));
    await waitFor(() => { expect(subnet().getAttribute('aria-invalid')).toBe('true'); });
    // numbers come in the locale's grouping (65 536): compared without it
    expect(described(subnet()).replace(/(\d)\s(?=\d)/g, '$1')).toContain(message);
    expect(document.activeElement).toBe(subnet());
    expect(source.calls).toEqual([]);
    expect(screen.queryByLabelText('Команда установки')).toBeNull();
  });

  it('a long pasted entry is cut short in the message', async () => {
    await agentStep();
    click(consent());
    type(subnet(), `${'x'.repeat(500)} a b c d`);
    click(button('Получить команду'));
    const text = described(subnet());
    expect(text).toContain(`${'x'.repeat(23)}…, a, b, …`);
    expect(text).not.toContain('x'.repeat(24));
  });

  it('a fixed list is sent on the next press', async () => {
    const source = await agentStep();
    click(consent());
    type(subnet(), '10.0.0.0/16');
    click(button('Получить команду'));
    await screen.findByText(/Слишком много адресов/);
    type(subnet(), '10.0.4.0/24');
    expect(screen.queryByText(/Слишком много адресов/)).toBeNull();
    click(button('Получить команду'));
    await screen.findByLabelText('Команда установки');
    expect(source.bodies[0]).toMatchObject({ discovery: { cidrs: ['10.0.4.0/24'] } });
  });

  it('a11y: a named group, the mockup line describes the checkbox, the field is required and hinted', async () => {
    await agentStep();
    expect(screen.getByRole('group', { name: 'Поиск сервисов в сети' })).toBeTruthy();
    expect(described(consent())).toContain(MOCKUP_LINE);
    click(consent());
    expect(subnet().getAttribute('aria-required')).toBe('true');
    expect(described(subnet())).toContain('Частная сеть IPv4, например 10.0.4.0/24');
    expect(subnet().maxLength).toBe(2000);
  });

  it('after an unknown outcome the consent and the subnet are frozen with the rest, and the retry sends the same body', async () => {
    let first = true;
    const source = await agentStep({
      fail: (call) => {
        if (!call.startsWith('createAgent') || !first) return null;
        first = false;
        return new NetworkError(new Error('down'), true);
      },
    });
    click(consent());
    type(subnet(), '10.0.4.0/24');
    click(button('Получить команду'));
    await screen.findByText(/агент мог быть создан/);
    expect(consent().matches(':disabled')).toBe(true);
    expect(subnet().matches(':disabled')).toBe(true);
    click(button('Получить команду'));
    await screen.findByLabelText('Команда установки');
    expect(source.bodies).toHaveLength(2);
    expect(source.bodies[1]).toEqual(source.bodies[0]);
    expect(source.keys[1]).toBe(source.keys[0]);
  });
});

describe('parseNetworks', () => {
  it('splits on commas, spaces and new lines, drops repeats, keeps the order, and asks the contract', () => {
    expect(parseNetworks('10.0.5.0/24,10.0.4.0/24\n10.0.5.0/24\t ,')).toEqual({ cidrs: ['10.0.5.0/24', '10.0.4.0/24'], problem: null });
    expect(parseNetworks('')).toEqual({ cidrs: [], problem: { kind: 'empty' } });
    expect(parseNetworks('  , ').problem).toEqual({ kind: 'empty' });
    expect(parseNetworks('8.8.8.0/24').problem).toEqual({ kind: 'not_private', items: ['8.8.8.0/24'] });
    expect(parseNetworks('10.0.0.0/20').problem).toBeNull();
    expect(parseNetworks('10.0.0.0/19').problem).toEqual({ kind: 'too_large', addresses: 8192 });
    const outside = (n: number): string => Array.from({ length: n }, (_, i) => `172.16.0.${String(i)}/32`).join(',');
    expect(parseNetworks(outside(98)).problem).toBeNull();
    expect(parseNetworks(outside(99)).problem).toEqual({ kind: 'allow_too_many', outside: 99, max: 98 });
  });
});
