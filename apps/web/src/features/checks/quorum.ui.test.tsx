import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import type { ListedCheck } from './allSource';
import { CheckFormView } from './CheckFormPage';
import { AllChecksView } from './ChecksPage';
import { createFakeCheckFormSource, FAKE_CHECKS, FAKE_SERVICE, type FakeOptions } from './fake';
import { createFakeAllChecksSource, sampleListedChecks } from './fakeList';

// T-423 (owner answer Q-20): K1 and G1 warn when the quorum of a check (min_locations) counts more locations than it has.
const OWNER: RoleOptions = { role: 'owner', unrestrictedScope: true };
const CLOCK = (): number => Date.UTC(2026, 11, 4, 12);
const HTTP = FAKE_CHECKS[0]!;
const AGENT = 'agent:00000000-0000-4000-8000-000000000b01';
const SHORT = /Точек проверки \(1\) меньше, чем нужно для подтверждения сбоя \(min_locations: 2\): инцидент не откроется\./;
const SHORT_AGENTS = /Облачных точек \(1\) меньше, чем нужно для подтверждения сбоя \(min_locations: 2\): их сбой инцидент не откроет, откроет только сбой агента\./;
const ANY = /меньше, чем нужно для подтверждения сбоя/;

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

async function form(options: FakeOptions, checkId: string | null, role: RoleOptions = OWNER) {
  const fake = createFakeCheckFormSource(options);
  const mode = checkId === null ? {} : { mode: { kind: 'edit' as const, checkId } };
  await renderProbe(<CheckFormView source={fake} serviceId={FAKE_SERVICE.id} now={CLOCK} {...mode} />, role);
  return fake;
}

const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /Сохранить изменения|Сохранить проверку/ });
const locations = () => screen.getByRole('group', { name: 'Проверять из' });

describe('K1: a quorum that can never be met is said under the locations', () => {
  it('a saved check stored with the old default (1 location, min_locations 2) warns; a save lowers it and the warning goes', async () => {
    const fake = await form({ checks: [{ ...HTTP, runFrom: ['fra'], minLocations: 2 }] }, HTTP.id);
    const warning = await screen.findByText(SHORT);
    // under the locations, in a live region
    expect(locations().contains(warning)).toBe(true);
    expect(warning.closest('[role="status"]')).not.toBeNull();
    // any save sends min_locations = the number of locations (the API refuses more), so the form shows the check as it will be
    fireEvent.change(screen.getByLabelText('Важность при сбое'), { target: { value: 'warning' } });
    await waitFor(() => { expect(screen.queryByText(ANY)).toBeNull(); });
    await waitFor(() => { expect(saveButton().disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.updates).toHaveLength(1); });
    expect(fake.calls.updates[0]!.body).toMatchObject({ run_from: ['fra'], min_locations: 1 });
  });

  it('a cloud and an agent with min_locations 2: the cloud alone never confirms, an agent failure still opens', async () => {
    await form({ checks: [{ ...HTTP, runFrom: ['fra', AGENT], minLocations: 2 }] }, HTTP.id);
    expect(await screen.findByText(SHORT_AGENTS)).toBeTruthy();
    // a second cloud location meets the quorum
    fireEvent.click(within(locations()).getByRole('checkbox', { name: 'Хельсинки' }));
    await waitFor(() => { expect(screen.queryByText(ANY)).toBeNull(); });
    // back to one cloud: warned again
    fireEvent.click(within(locations()).getByRole('checkbox', { name: 'Хельсинки' }));
    expect(await screen.findByText(SHORT_AGENTS)).toBeTruthy();
  });

  it('a saved check whose quorum can be met, or that has none, shows no warning', async () => {
    // 3 clouds, min 2 (the fake's HTTP check)
    await form({}, HTTP.id);
    await screen.findByRole('heading', { level: 1, name: 'Изменить проверку' });
    expect(screen.queryByText(ANY)).toBeNull();
    cleanup();
    // agent only, min 2: no quorum, any agent confirms
    await form({ checks: [{ ...HTTP, runFrom: [AGENT], minLocations: 2 }] }, HTTP.id);
    await screen.findByRole('heading', { level: 1, name: 'Изменить проверку' });
    expect(screen.queryByText(ANY)).toBeNull();
  });

  it('a new check is created with min_locations 1 and never warns, whatever is ticked', async () => {
    const fake = await form({}, null);
    fireEvent.change(await screen.findByLabelText('Путь от базового URL'), { target: { value: '/health' } });
    for (const name of ['Хельсинки', 'Москва']) fireEvent.click(within(locations()).getByRole('checkbox', { name }));
    expect(screen.queryByText(ANY)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^(Проверить|Повторить)$/ }));
    await screen.findByText('Проверка прошла');
    await waitFor(() => { expect(saveButton().disabled).toBe(false); });
    fireEvent.click(saveButton());
    await waitFor(() => { expect(fake.calls.creates).toHaveLength(1); });
    expect(fake.calls.creates[0]!.body).toMatchObject({ run_from: ['fra', 'msk'], min_locations: 1 });
  });

  it('in English through the same messages', async () => {
    await form({ checks: [{ ...HTTP, runFrom: ['fra'], minLocations: 2 }] }, HTTP.id, { ...OWNER, locale: 'en' });
    expect(await screen.findByText('Fewer locations (1) than a failure needs to be confirmed (min_locations: 2): no incident will open.')).toBeTruthy();
  });
});

describe('G1: the row of such a check says so', () => {
  const withChecks = (patch: Partial<ListedCheck>): Readonly<Record<string, readonly ListedCheck[]>> => {
    const sample = sampleListedChecks();
    const gateway = sample[FAKE_SERVICE.id]!.map((c) => ({ ...c, ...patch }));
    return { ...sample, [FAKE_SERVICE.id]: gateway };
  };

  it('warns on the row of the short check only', async () => {
    await renderProbe(<AllChecksView source={createFakeAllChecksSource({ checks: withChecks({ runFrom: ['fra'], minLocations: 2 }) })} />, OWNER);
    const warning = await screen.findByText(SHORT);
    const row = warning.closest('tr');
    expect(row).not.toBeNull();
    expect(within(row!).getByText('https://gateway.padelapp.club/push-api/health')).toBeTruthy();
    // the other sample rows (3 regions / min 2, one region / min 1, agents only) do not warn
    expect(screen.getAllByText(ANY)).toHaveLength(1);
  });

  it('a cloud and an agent: the text for the agents', async () => {
    await renderProbe(<AllChecksView source={createFakeAllChecksSource({ checks: withChecks({ runFrom: ['fra', AGENT], minLocations: 2 }) })} />, OWNER);
    expect(await screen.findByText(SHORT_AGENTS)).toBeTruthy();
  });

  it('the sample list as the mockup has it: no warning', async () => {
    await renderProbe(<AllChecksView source={createFakeAllChecksSource({ checks: sampleListedChecks() })} />, OWNER);
    await screen.findByRole('table');
    expect(screen.queryByText(ANY)).toBeNull();
  });
});
