import type { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resourcesForEvent } from '../../app/api/invalidation';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { ACTOR, createFakeIncidentsSource, sampleIncidents, uuid, type FakeIncidents, type FakeOptions } from './fake';
import { IncidentView } from './IncidentPage';
import { POLL_MS, type IncidentsSource } from './source';
import { advance, manualClock, mount, T0, type ManualClock, type Who } from './harness.test-utils';
import { preferred, readServerProblem } from './useIncidents';
import { readBadgePage, useOpenBadge } from './badge';
import { renderApp, snapshotWithRole } from '../../app/test/helpers';
import { probe, probeLoaders } from '../search/probe.test-utils';
import type { IncidentDetailRecord, IncidentRecord } from './contract';
import { loadDemoIncidents } from './useSource';
import { loadDemoPostmortem } from '../postmortem/useSource';
import { SAMPLE_INCIDENT_ID, SAMPLE_POSTMORTEM, sampleContext } from '../postmortem/fake';
import { EMPTY_SECTIONS } from '../postmortem/source';

const OWNER: Who = { role: 'owner' };
const ENGINEER: Who = { role: 'engineer' };
const VIEWER: Who = { role: 'viewer' };
const WAITING = uuid(1);
const ACKED = uuid(2);
const RESOLVED = uuid(3);

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

function fakeOf(options: FakeOptions = {}, rows?: IncidentDetailRecord[]): FakeIncidents {
  return createFakeIncidentsSource(rows ?? sampleIncidents(T0), { now: () => T0, ...options });
}

async function openIncident(id: string, who: Who = OWNER, source: IncidentsSource = fakeOf(), clock: ManualClock = manualClock(), width = 1440) {
  const app = await mount(<IncidentView source={source} incidentId={id} />, who, clock, width);
  return { app, source, clock };
}

const unknownOutcome = (): ApiError => new ApiError({ code: 'unknown_code', status: 503, message: 'gateway' });
const TITLE = 'gateway: /push-api/health отвечает 503';
const ACTIONS = ['Беру', 'Обновить статус-страницу', 'Эскалировать', 'Решено'];

describe('A2: the incident', () => {
  it('shows the tags, the title, the chronology and the cards', async () => {
    await openIncident(WAITING);
    expect(await screen.findByRole('heading', { level: 1, name: 'gateway: /push-api/health отвечает 503' })).toBeTruthy();
    expect(screen.getByText('Критично')).toBeTruthy();
    expect(screen.getByText('Ждёт подтверждения')).toBeTruthy();
    expect(screen.getByText('14 мин')).toBeTruthy();
    const timeline = screen.getByRole('list', { name: 'Хронология' });
    expect(within(timeline).getByText('Создан инцидент INC-147')).toBeTruthy();
    expect(within(timeline).getByText('Уведомлён: дежурный')).toBeTruthy();
    expect(screen.getByText('Не обновлялась')).toBeTruthy();
    expect(screen.getByText(/15 срабатываний/)).toBeTruthy();
    expect((screen.getByRole('link', { name: 'Инциденты' })).getAttribute('href')).toBe('/incidents');
  });
  it('N2: the summary has the sections, the sources and the note; the status page text is prefilled and editable', async () => {
    const source = fakeOf();
    await openIncident(WAITING, OWNER, source);
    const summary = await screen.findByRole('region', { name: 'Сводка' });
    expect(within(summary).getByText('Что происходит')).toBeTruthy();
    expect(within(summary).getByText('Вероятная причина')).toBeTruthy();
    expect(within(summary).getByText('Поднять квоту FCM')).toBeTruthy();
    expect(within(summary).getByText('деплой 1.4.2')).toBeTruthy();
    expect(within(summary).getByText(/ИИ можно отключить/)).toBeTruthy();
    fireEvent.click(within(summary).getByRole('button', { name: 'Текст для статус-страницы' }));
    const dialog = await screen.findByRole('dialog', { name: 'Обновить статус-страницу' });
    const message = within(dialog).getByLabelText<HTMLTextAreaElement>(/^Сообщение для пользователей/);
    expect(message.value).toContain('fcm: quota exceeded');
    fireEvent.change(within(dialog).getByLabelText('Состояние'), { target: { value: 'identified' } });
    fireEvent.change(message, { target: { value: 'Причина найдена, чиним.' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Опубликовать' }));
    await waitFor(() => { expect(source.calls.writes).toHaveLength(1); });
    expect(source.calls.writes[0]).toMatchObject({ call: 'statusPage', body: { state: 'identified', message: 'Причина найдена, чиним.' } });
    expect(await screen.findByText('Статус-страница обновлена')).toBeTruthy();
    expect(await screen.findByText('Причина найдена, чиним.', { selector: '.inc-sp span' })).toBeTruthy();
  });
  it('without a summary it says so and offers no status page text', async () => {
    const rows = sampleIncidents(T0).map((r) => ({ ...r, ai_summary: null }));
    await openIncident(WAITING, OWNER, fakeOf({}, rows));
    const summary = await screen.findByRole('region', { name: 'Сводка' });
    expect(within(summary).getByText('Сводки нет.')).toBeTruthy();
    expect(within(summary).queryByRole('button')).toBeNull();
  });
  it('AI off for the company or its region (T-082): no summary card and no AI controls at all', async () => {
    const rows = sampleIncidents(T0).map((r) => ({ ...r, ai_summary: { state: 'unavailable', reason: 'company_off' } }));
    await openIncident(WAITING, OWNER, fakeOf({}, rows));
    expect(await screen.findByRole('button', { name: 'Беру' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Сводка' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Текст для статус-страницы' })).toBeNull();
  });
  it('pending and failed say so; the sources of the API carry their kind (T-082)', async () => {
    const with_ = (doc: ReturnType<typeof sampleIncidents>[number]['ai_summary']) => sampleIncidents(T0).map((r) => ({ ...r, ai_summary: doc }));
    await openIncident(WAITING, OWNER, fakeOf({}, with_({ state: 'pending' })));
    expect(within(await screen.findByRole('region', { name: 'Сводка' })).getByText(/Сводка готовится/)).toBeTruthy();
    cleanup();
    await openIncident(WAITING, OWNER, fakeOf({}, with_({ state: 'failed' })));
    expect(within(await screen.findByRole('region', { name: 'Сводка' })).getByText(/Не удалось собрать сводку/)).toBeTruthy();
    cleanup();
    const ready = {
      state: 'ready', happening: 'Шлюз отвечает 503.', cause: 'Возможно, из-за деплоя 1.4.2.', actions: ['Откатить'], sources: ['gateway · http', 'gateway 1.4.2', 'INC-12'],
      source_refs: [{ kind: 'check', id: uuid(1), label: 'gateway · http' }, { kind: 'deploy', id: uuid(2), label: 'gateway 1.4.2' }, { kind: 'incident', id: uuid(3), label: 'INC-12' }],
      updated_at: new Date(T0).toISOString(),
    };
    await openIncident(WAITING, OWNER, fakeOf({}, with_(ready)));
    const summary = await screen.findByRole('region', { name: 'Сводка' });
    expect(within(summary).getByText('проверка: gateway · http')).toBeTruthy();
    expect(within(summary).getByText('деплой: gateway 1.4.2')).toBeTruthy();
    expect(within(summary).getByText('похожий инцидент: INC-12')).toBeTruthy();
    expect(within(summary).getByText('Возможно, из-за деплоя 1.4.2.')).toBeTruthy();
  });
  it('a stranger id and a missing incident are the same "no such incident" screen', async () => {
    await openIncident('history');
    expect(await screen.findByRole('heading', { name: /Такого инцидента нет/ })).toBeTruthy();
    cleanup();
    await openIncident(uuid(555));
    expect(await screen.findByRole('heading', { name: /Такого инцидента нет/ })).toBeTruthy();
  });
  it('403 on load is the forbidden screen and is not retried', async () => {
    const source = fakeOf({ fail: (call) => (call === 'get' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) });
    await openIncident(WAITING, OWNER, source);
    expect(await screen.findByRole('heading', { name: 'Нет доступа' })).toBeTruthy();
    expect(source.calls.gets).toHaveLength(1);
  });
  it('shows English when the profile says so', async () => {
    await openIncident(WAITING, { role: 'owner', locale: 'en' });
    expect(await screen.findByRole('button', { name: 'Take it' })).toBeTruthy();
    expect(screen.getByText('Waiting for acknowledgement')).toBeTruthy();
    expect((screen.getByRole('timer')).textContent).toContain('in 4:32');
  });
});

describe('who sees which actions', () => {
  it('a waiting incident offers everything to an engineer', async () => {
    await openIncident(WAITING, ENGINEER);
    for (const name of ACTIONS) expect(await screen.findByRole('button', { name })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Добавить заметку' })).toBeTruthy();
  });
  it('an acknowledged one offers escalate by hand, resolve and the status page, not ack', async () => {
    await openIncident(ACKED, ENGINEER);
    await screen.findByRole('button', { name: 'Решено' });
    expect(screen.queryByRole('button', { name: 'Беру' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Эскалировать' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Обновить статус-страницу' })).toBeTruthy();
    expect(screen.getByText('отменена')).toBeTruthy();
  });
  it('a resolved one offers only a note', async () => {
    await openIncident(RESOLVED, ENGINEER);
    await screen.findByRole('button', { name: 'Добавить заметку' });
    for (const name of ACTIONS) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByText('остановлена')).toBeTruthy();
    expect(screen.getByText(/Закрыт автоматически: проверка снова в норме/)).toBeTruthy();
  });
  it('a resolved incident links to its postmortem', async () => {
    await openIncident(RESOLVED, ENGINEER);
    const link = await screen.findByRole('link', { name: 'Постмортем' });
    expect(link.getAttribute('href')).toBe(`/incidents/${RESOLVED}/postmortem`);
  });
  it('an open incident without a postmortem has no link', async () => {
    await openIncident(WAITING, ENGINEER);
    await screen.findByRole('heading', { level: 1, name: TITLE });
    expect(screen.queryByRole('link', { name: 'Постмортем' })).toBeNull();
  });
  it('an incident with has_postmortem false has no link, no banner and no GET of the postmortem', async () => {
    const source = fakeOf({ postmortems: [] });
    await openIncident(RESOLVED, ENGINEER, source);
    await screen.findByRole('heading', { level: 1, name: /mailer/ });
    expect(screen.queryByRole('link', { name: 'Постмортем' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(source.calls.gets.length).toBeGreaterThan(0);
  });
  it('an open incident that already has a postmortem shows the link', async () => {
    await openIncident(WAITING, ENGINEER, fakeOf({ postmortems: [WAITING] }));
    const link = await screen.findByRole('link', { name: 'Постмортем' });
    expect(link.getAttribute('href')).toBe(`/incidents/${WAITING}/postmortem`);
  });
  it('the link appears after the fake saves a postmortem (has_postmortem is set) and the incident is read again', async () => {
    const source = fakeOf({ postmortems: [] });
    await openIncident(RESOLVED, ENGINEER, source);
    await screen.findByRole('heading', { level: 1, name: /mailer/ });
    expect(screen.queryByRole('link', { name: 'Постмортем' })).toBeNull();
    source.savePostmortem(RESOLVED);
    expect(source.rows().find((r) => r.id === RESOLVED)?.has_postmortem).toBe(true);
    cleanup();
    await openIncident(RESOLVED, ENGINEER, source);
    expect(await screen.findByRole('link', { name: 'Постмортем' })).toBeTruthy();
  });
  it('INC-143 of the postmortem sample is in the incidents sample: the same id, number, title, environment and times, with its postmortem', async () => {
    const row = sampleIncidents(T0).find((r) => r.id === SAMPLE_INCIDENT_ID);
    // T-454: both from the fixed clock, so the test does not depend on the real date; INC-143 starts before T0
    const sample = sampleContext(T0);
    expect(SAMPLE_POSTMORTEM.incidentId).toBe(SAMPLE_INCIDENT_ID);
    expect(row).toMatchObject({
      number: 143, title: sample.title, env_id: sample.envId, status: 'resolved',
      started_at: sample.startedAt, acked_at: sample.ackedAt, resolved_at: sample.resolvedAt,
    });
    expect(Date.parse(row?.resolved_at ?? '')).toBeLessThan(T0);
    // the postmortem fake starts with a draft of INC-143, so by default the incident says so; `postmortems: []` still means none
    expect(fakeOf().rows().find((r) => r.id === SAMPLE_INCIDENT_ID)?.has_postmortem).toBe(true);
    expect(fakeOf({ postmortems: [] }).rows().some((r) => r.has_postmortem)).toBe(false);
    await openIncident(SAMPLE_INCIDENT_ID, VIEWER);
    await screen.findByRole('heading', { level: 1, name: sample.title });
    expect(screen.getByRole('link', { name: 'Постмортем' }).getAttribute('href')).toBe(`/incidents/${SAMPLE_INCIDENT_ID}/postmortem`);
  });
  it('demo mode: the postmortem fake is given the incidents demo fake, so a saved postmortem shows the link on the incident page', async () => {
    const incidents = await loadDemoIncidents();
    const postmortem = await loadDemoPostmortem();
    // one fake per demo session for both features
    expect(await loadDemoIncidents()).toBe(incidents);
    expect(await loadDemoPostmortem()).toBe(postmortem);
    const disk = uuid(4);
    await openIncident(disk, ENGINEER, incidents);
    await screen.findByRole('heading', { level: 1, name: /Диск/ });
    expect(screen.queryByRole('link', { name: 'Постмортем' })).toBeNull();
    await postmortem.save(disk, { status: 'draft', sections: EMPTY_SECTIONS, tasks: [] });
    cleanup();
    await openIncident(disk, ENGINEER, incidents);
    const link = await screen.findByRole('link', { name: 'Постмортем' });
    expect(link.getAttribute('href')).toBe(`/incidents/${disk}/postmortem`);
  });
  it('a viewer sees the postmortem link of an incident that has one', async () => {
    await openIncident(RESOLVED, VIEWER);
    const link = await screen.findByRole('link', { name: 'Постмортем' });
    expect(link.getAttribute('href')).toBe(`/incidents/${RESOLVED}/postmortem`);
  });
  it('a viewer and a member with an unknown role get no action at all', async () => {
    // an unknown role never reaches the screen (the route guard denies it); it is covered in the rules test
    for (const who of [VIEWER]) {
      await openIncident(WAITING, who);
      await screen.findByRole('heading', { level: 1, name: TITLE });
      for (const name of [...ACTIONS, 'Добавить заметку', 'Текст для статус-страницы']) expect(screen.queryByRole('button', { name })).toBeNull();
      expect(screen.getByText(/могут инженеры и выше/)).toBeTruthy();
      cleanup();
    }
  });
  it('an unknown status of a newer server is shown as sent and offers nothing', async () => {
    const rows = sampleIncidents(T0).map((r) => (r.id === WAITING ? { ...r, status: 'paused' } : r));
    await openIncident(WAITING, OWNER, fakeOf({}, rows));
    expect(await screen.findByText('paused')).toBeTruthy();
    for (const name of [...ACTIONS, 'Добавить заметку']) expect(screen.queryByRole('button', { name })).toBeNull();
  });
});

describe('the countdown to escalate_at', () => {
  it('counts down from the server time on an injected clock and does not announce every second', async () => {
    const { clock } = await openIncident(WAITING);
    const timer = await screen.findByRole('timer');
    expect((timer).textContent).toContain('через 4:32');
    expect(screen.getByText(/следующий уровень в/)).toBeTruthy();
    advance(clock, 1000);
    expect((timer).textContent).toContain('через 4:31');
    advance(clock, 60_000);
    expect((timer).textContent).toContain('через 3:31');
    // no live region around the number, and the status region next to it stays empty until the time runs out
    expect(timer.closest('[aria-live], [role="status"], [role="alert"]')).toBeNull();
    expect(timer.getAttribute('aria-live')).toBeNull();
    for (const region of screen.getAllByRole('status')) expect(region.textContent).not.toMatch(/\d:\d\d/);
  });
  it('at zero it says so once and re-reads the incident once; the server does the escalating', async () => {
    const source = fakeOf();
    const { clock } = await openIncident(WAITING, OWNER, source);
    await screen.findByRole('timer');
    expect(source.calls.gets).toHaveLength(1);
    advance(clock, 271_000);
    expect((screen.getByRole('timer')).textContent).toContain('через 0:01');
    advance(clock, 1000);
    expect(await screen.findByText('идёт эскалация')).toBeTruthy();
    expect(screen.queryByRole('timer')).toBeNull();
    await waitFor(() => { expect(source.calls.gets).toHaveLength(2); });
    advance(clock, 10_000);
    expect(source.calls.gets).toHaveLength(2);
    expect(screen.getByText('Время подтверждения вышло, эскалация идёт.')).toBeTruthy();
  });
  it('an unparsable time shows no countdown and no broken number', async () => {
    const rows = sampleIncidents(T0).map((r) => (r.id === WAITING ? { ...r, escalate_at: 'not a time' } : r));
    await openIncident(WAITING, OWNER, fakeOf({}, rows));
    expect(await screen.findByText('следующего уровня нет')).toBeTruthy();
    expect(screen.queryByRole('timer')).toBeNull();
  });
});

describe('acting on an incident', () => {
  it('ack: one key, the state changes, the countdown is cancelled, the focus lands on the heading', async () => {
    const source = fakeOf();
    await openIncident(WAITING, ENGINEER, source);
    fireEvent.click(await screen.findByRole('button', { name: 'Беру' }));
    expect(await screen.findByText('Инцидент ваш, эскалация отменена')).toBeTruthy();
    expect(source.calls.writes).toHaveLength(1);
    expect(source.calls.writes[0]?.call).toBe('ack');
    expect(source.calls.writes[0]?.key).toMatch(/^[0-9a-f-]{36}$/);
    await waitFor(() => { expect(screen.queryByRole('timer')).toBeNull(); });
    expect(screen.getByText('отменена')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Беру' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: TITLE }));
    expect(await screen.findByText('Вы подтвердили')).toBeTruthy();
  });
  it('an unknown outcome says "may already be saved", re-reads, and the retry uses the SAME key', async () => {
    let fails = 1;
    const source = fakeOf({ fail: (call) => (call === 'ack' && fails-- > 0 ? unknownOutcome() : null) });
    await openIncident(WAITING, ENGINEER, source);
    fireEvent.click(await screen.findByRole('button', { name: 'Беру' }));
    expect(await screen.findByText('Не удалось узнать результат')).toBeTruthy();
    expect(screen.getByText(/могло уже сохраниться/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.gets.length).toBeGreaterThan(1); });
    fireEvent.click(screen.getByRole('button', { name: 'Беру' }));
    await waitFor(() => { expect(source.calls.writes).toHaveLength(2); });
    expect(source.calls.writes[1]?.key).toBe(source.calls.writes[0]?.key);
  });
  it('a network error is an unknown outcome too', async () => {
    let fails = 1;
    const source = fakeOf({ fail: (call) => (call === 'ack' && fails-- > 0 ? new TypeError('Failed to fetch') : null) });
    await openIncident(WAITING, ENGINEER, source);
    fireEvent.click(await screen.findByRole('button', { name: 'Беру' }));
    expect(await screen.findByText(/могло уже сохраниться/)).toBeTruthy();
  });
  it('409 says the state moved on and refreshes; 403 says no right; neither is retried', async () => {
    const stale = fakeOf({ fail: (call) => (call === 'ack' ? new ApiError({ code: 'conflict', status: 409, message: 'x' }) : null) });
    await openIncident(WAITING, ENGINEER, stale);
    fireEvent.click(await screen.findByRole('button', { name: 'Беру' }));
    expect(await screen.findByText(/уже изменилось/)).toBeTruthy();
    await waitFor(() => { expect(stale.calls.gets.length).toBeGreaterThan(1); });
    expect(stale.calls.writes).toHaveLength(1);
    cleanup();
    const denied = fakeOf({ fail: (call) => (call === 'ack' ? new ApiError({ code: 'forbidden', status: 403, message: 'x' }) : null) });
    await openIncident(WAITING, ENGINEER, denied);
    fireEvent.click(await screen.findByRole('button', { name: 'Беру' }));
    expect(await screen.findByText('У вас нет права на это действие.')).toBeTruthy();
    expect(denied.calls.writes).toHaveLength(1);
    expect(denied.calls.gets).toHaveLength(1);
  });
  it('resolve asks first, traps the focus, gives it back on cancel, and resolves on confirm', async () => {
    const source = fakeOf();
    await openIncident(ACKED, ENGINEER, source);
    const opener = await screen.findByRole('button', { name: 'Решено' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('alertdialog', { name: 'Закрыть инцидент INC-146?' });
    expect((dialog).contains(document.activeElement as HTMLElement)).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Отмена' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    expect(document.activeElement).toBe(opener);
    expect(source.calls.writes).toHaveLength(0);
    fireEvent.click(opener);
    const again = await screen.findByRole('alertdialog');
    fireEvent.click(within(again).getByRole('button', { name: 'Решено' }));
    await waitFor(() => { expect(document.querySelector('.inc-feedback')?.textContent).toBe('Инцидент решён'); });
    expect(source.calls.writes.map((w) => w.call)).toEqual(['resolve']);
    await waitFor(() => { expect(screen.queryByRole('button', { name: 'Решено' })).toBeNull(); });
    expect(screen.getByText('Решён')).toBeTruthy();
  });
  it('an unknown outcome of a confirmed escalation stays in the dialog and says "may already be saved"', async () => {
    const source = fakeOf({ fail: (call) => (call === 'escalate' ? unknownOutcome() : null) });
    await openIncident(WAITING, ENGINEER, source);
    fireEvent.click(await screen.findByRole('button', { name: 'Эскалировать' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Эскалировать инцидент INC-147?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Эскалировать' }));
    expect(await within(dialog).findByText(/могло уже сохраниться/)).toBeTruthy();
    await waitFor(() => { expect(source.calls.gets.length).toBeGreaterThan(1); });
  });
  it('a note: control and invisible characters are refused, line endings become LF, the retry after an unknown outcome keeps the key', async () => {
    let fails = 1;
    const source = fakeOf({ fail: (call) => (call === 'note' && fails-- > 0 ? unknownOutcome() : null) });
    await openIncident(ACKED, ENGINEER, source);
    fireEvent.click(await screen.findByRole('button', { name: 'Добавить заметку' }));
    const dialog = await screen.findByRole('dialog', { name: 'Заметка к INC-146' });
    const field = within(dialog).getByLabelText(/^Текст заметки/);
    fireEvent.change(field, { target: { value: `скрыто${String.fromCodePoint(0x200b)}тут` } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить заметку' }));
    expect(await within(dialog).findByText('В тексте есть недопустимые символы')).toBeTruthy();
    expect(source.calls.writes).toHaveLength(0);
    fireEvent.change(field, { target: { value: 'строка 1\r\nстрока 2' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить заметку' }));
    expect(await within(dialog).findByText(/могло уже сохраниться/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Добавить заметку' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(source.calls.writes).toHaveLength(2);
    expect(source.calls.writes[1]?.key).toBe(source.calls.writes[0]?.key);
    expect(source.calls.writes[1]?.body).toEqual({ text: 'строка 1\nстрока 2' });
    expect(await screen.findByText('Заметка добавлена')).toBeTruthy();
  });
  it('a long incident loads its events page by page', async () => {
    const source = fakeOf({ eventsPerPage: 1 });
    await openIncident(ACKED, OWNER, source);
    await screen.findByText('Создан инцидент INC-146');
    expect(screen.queryByText('Подтверждено: Игорь Савин')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё события' }));
    expect(await screen.findByText('Подтверждено: Игорь Савин')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Показать ещё события' }));
    expect(await screen.findByText(/certbot не обновил сертификат/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Показать ещё события' })).toBeNull();
  });
});

/** What the live channel does on a `check.result`: the resources it names are made stale (and the ones on screen re-read). */
async function liveCheckResult(client: QueryClient): Promise<void> {
  const resources = new Set(resourcesForEvent('check.result'));
  await act(async () => {
    await client.invalidateQueries({ predicate: (q) => typeof q.queryKey[3] === 'string' && resources.has(q.queryKey[3]) });
  });
}

describe('A2: the chain, the last error, the names', () => {
  it('the root-cause incident: the chain of the grouped services down to the root, the last failure of its check', async () => {
    const source = fakeOf();
    await openIncident(WAITING, OWNER, source);
    const chain = await screen.findByRole('region', { name: 'Цепочка зависимостей' });
    // the card is there before the graph: wait for the chain itself
    const list = await within(chain).findByRole('list', { name: 'Цепочка от зависимых сервисов к первопричине' });
    expect(within(list).getByText('checkout-web')).toBeTruthy();
    expect(within(list).getAllByRole('listitem').map((li) => li.querySelector('.inc-node-name')?.textContent)).toEqual(['checkout-web', 'push-worker', 'gateway']);
    expect(within(chain).getByText('первопричина')).toBeTruthy();
    // the unconfirmed traffic edge of mailer takes no part, and postgres-main (a dependency of the root) is not a dependent
    expect(within(chain).queryByText('mailer')).toBeNull();
    expect(within(chain).queryByText('postgres-main')).toBeNull();
    const last = screen.getByRole('region', { name: 'Последняя ошибка' });
    expect(await within(last).findByText('HTTP 503: fcm: quota exceeded')).toBeTruthy();
    expect(within(last).getByText(/точка: fra/)).toBeTruthy();
    expect(within(last).getByText('код 503 · 182 мс')).toBeTruthy();
    // the timeline names the grouped service by the graph
    expect(within(screen.getByRole('list', { name: 'Хронология' })).getByText(/^push-worker/)).toBeTruthy();
    expect(source.calls.graphs).toEqual([uuid(900)]);
    // the window starts at the incident's start and ends now (open)
    expect(source.calls.results[0]).toMatchObject({ checkId: uuid(801), envId: uuid(900), from: new Date(T0 - 14 * 60_000).toISOString(), to: null });
    // as the API serves it: no node state, so no state words
    for (const word of ['сбой', 'деградация', 'в норме']) expect(within(chain).queryByText(word)).toBeNull();
  });
  it('acknowledged by a colleague: the owner line and the timeline name them; no grouped alerts, so no root cause', async () => {
    await openIncident(ACKED);
    expect(await screen.findByText('Ведёт: Игорь Савин')).toBeTruthy();
    expect(await screen.findByText('Подтверждено: Игорь Савин')).toBeTruthy();
    const chain = screen.getByRole('region', { name: 'Цепочка зависимостей' });
    expect(await within(chain).findByText('auth')).toBeTruthy();
    expect(within(chain).queryByText('первопричина')).toBeNull();
  });
  it('a resolved incident: the window is its start to its resolution; notes of an API token and of an id outside the list are neutral', async () => {
    const source = fakeOf();
    await openIncident(RESOLVED, OWNER, source);
    // an API token acts under its own id (and the list stops at 1000): never "former member"
    expect(await screen.findAllByText('Заметка · участник или API-токен')).toHaveLength(2);
    expect(screen.queryByText(/бывший/i)).toBeNull();
    const last = screen.getByRole('region', { name: 'Последняя ошибка' });
    expect(await within(last).findByText('timeout 5000 ms')).toBeTruthy();
    const startedAt = new Date(T0 - 30 * 60 * 60_000).toISOString();
    const resolvedAt = new Date(T0 - 30 * 60 * 60_000 + 2 * 60_000).toISOString();
    expect(source.calls.results).toHaveLength(1);
    expect(source.calls.results[0]).toMatchObject({ from: startedAt, to: resolvedAt });
  });
  it('in English an API token actor is "a member or an API token"', async () => {
    await openIncident(RESOLVED, { role: 'owner', locale: 'en' });
    expect(await screen.findAllByText('Note · a member or an API token')).toHaveLength(2);
  });
  it('no service and no failure in the window: both cards say so, nothing breaks', async () => {
    await openIncident(uuid(4));
    const chain = await screen.findByRole('region', { name: 'Цепочка зависимостей' });
    expect(within(chain).getByText('Инцидент не привязан к сервису: цепочку не из чего построить.')).toBeTruthy();
    const last = screen.getByRole('region', { name: 'Последняя ошибка' });
    expect(await within(last).findByText('Среди последних результатов проверки ошибок нет.')).toBeTruthy();
  });
  it('the graph, the results and the members failed: placeholders with a retry, the timeline falls back to "a member"', async () => {
    let failing = true;
    const source = fakeOf({ fail: (call) => (failing && (call === 'graph' || call === 'results' || call === 'members') ? new ApiError({ code: 'validation_failed', status: 422, message: 'bad' }) : null) });
    await openIncident(ACKED, OWNER, source);
    const chain = await screen.findByRole('region', { name: 'Цепочка зависимостей' });
    expect(await within(chain).findByText('Не удалось загрузить граф зависимостей.')).toBeTruthy();
    const last = screen.getByRole('region', { name: 'Последняя ошибка' });
    expect(await within(last).findByText('Не удалось загрузить результаты проверки.')).toBeTruthy();
    expect(await screen.findByText('Участник подтвердил')).toBeTruthy();
    expect(screen.getByText('Ведёт: Участник')).toBeTruthy();
    expect(screen.queryByText(/бывший участник/i)).toBeNull();
    failing = false;
    fireEvent.click(within(chain).getByRole('button', { name: 'Повторить' }));
    expect(await within(chain).findByText('auth')).toBeTruthy();
    fireEvent.click(within(last).getByRole('button', { name: 'Повторить' }));
    expect(await within(last).findByText('сертификат истекает через 9 дней')).toBeTruthy();
  });
  it('a limited member: the company-wide graph and members are not asked; the chain says so, no retry; the last error still shows', async () => {
    const source = fakeOf();
    await openIncident(ACKED, { role: 'engineer', unrestricted: false }, source);
    const chain = await screen.findByRole('region', { name: 'Цепочка зависимостей' });
    expect(within(chain).getByText('Цепочка зависимостей недоступна при вашем доступе.')).toBeTruthy();
    expect(within(chain).queryByRole('button')).toBeNull();
    const last = screen.getByRole('region', { name: 'Последняя ошибка' });
    expect(await within(last).findByText('сертификат истекает через 9 дней')).toBeTruthy();
    expect(await screen.findByText('Участник подтвердил')).toBeTruthy();
    expect(screen.getByText('Ведёт: Участник')).toBeTruthy();
    expect(source.calls.graphs).toHaveLength(0);
    expect(source.calls.members).toHaveLength(0);
  });
  it('a 403 of the graph and of the results is final: a placeholder without a retry, asked once, not re-read by a check.result', async () => {
    const denied = (): ApiError => new ApiError({ code: 'forbidden', status: 403, message: 'env_scope_denied' });
    const source = fakeOf({ fail: (call) => (call === 'graph' || call === 'results' ? denied() : null) });
    const { app } = await openIncident(WAITING, OWNER, source);
    const chain = await screen.findByRole('region', { name: 'Цепочка зависимостей' });
    expect(await within(chain).findByText('Цепочка зависимостей недоступна при вашем доступе.')).toBeTruthy();
    expect(within(chain).queryByRole('button')).toBeNull();
    const last = screen.getByRole('region', { name: 'Последняя ошибка' });
    expect(await within(last).findByText('Результаты проверки недоступны при вашем доступе.')).toBeTruthy();
    expect(within(last).queryByRole('button')).toBeNull();
    await liveCheckResult(app.app.queryClient);
    expect(source.calls.graphs).toHaveLength(1);
    expect(source.calls.results).toHaveLength(1);
    // both refusals never go stale (no re-read on the next mount): the staleTime as wired
    for (const resource of ['incident-graph', 'incident-last-error']) {
      const query = app.app.queryClient.getQueryCache().getAll().find((q) => q.queryKey[3] === resource && q.observers.length > 0);
      const stale = query?.observers[0]?.options.staleTime;
      expect(typeof stale === 'function' && query !== undefined ? stale(query) : stale, resource).toBe(Number.POSITIVE_INFINITY);
    }
  });
  it('a check.result does not re-read the graph or the 100 results (their own resources)', async () => {
    const source = fakeOf();
    const { app } = await openIncident(WAITING, OWNER, source);
    const last = await screen.findByRole('region', { name: 'Последняя ошибка' });
    expect(await within(last).findByText('HTTP 503: fcm: quota exceeded')).toBeTruthy();
    await screen.findByText('push-worker', { selector: '.inc-node-name' });
    await liveCheckResult(app.app.queryClient);
    expect(source.calls.graphs).toHaveLength(1);
    expect(source.calls.results).toHaveLength(1);
  });
  it('the results of an open incident are polled; after a 403 they are not (the poll as wired, read from the cache)', async () => {
    const pollOf = (client: QueryClient): unknown => {
      const query = client.getQueryCache().getAll().find((q) => q.queryKey[3] === 'incident-last-error' && q.observers.length > 0);
      const interval = query?.observers[0]?.options.refetchInterval;
      return typeof interval === 'function' && query !== undefined ? interval(query) : interval;
    };
    const { app } = await openIncident(WAITING, OWNER, fakeOf());
    await screen.findByText('HTTP 503: fcm: quota exceeded');
    expect(pollOf(app.app.queryClient)).toBe(POLL_MS);
    cleanup();
    expect(takeUnexpectedErrors()).toEqual([]);
    const denied = fakeOf({ fail: (call) => (call === 'results' ? new ApiError({ code: 'forbidden', status: 403, message: 'no' }) : null) });
    const second = await openIncident(WAITING, OWNER, denied);
    await screen.findByText('Результаты проверки недоступны при вашем доступе.');
    expect(pollOf(second.app.app.queryClient)).toBe(false);
  });
  it('an open incident older than 30 days: the window fits the server\'s 30 days even with its clock 5 minutes later', async () => {
    const rows = sampleIncidents(T0).map((r) => (r.id === WAITING ? { ...r, started_at: new Date(T0 - 40 * 86_400_000).toISOString() } : r));
    const fail = { time: new Date(T0 - 86_400_000).toISOString(), env_id: uuid(900), location: 'fra', ok: false, outcome: 'fail', status: 503, latency_ms: 90, error: 'old but in the window' } as const;
    const source = fakeOf({ serverLagMs: 5 * 60_000, results: { [uuid(801)]: [fail] } }, rows);
    await openIncident(WAITING, OWNER, source);
    const last = await screen.findByRole('region', { name: 'Последняя ошибка' });
    expect(await within(last).findByText('old but in the window')).toBeTruthy();
    expect(within(last).queryByText('Не удалось загрузить результаты проверки.')).toBeNull();
    expect(source.calls.results[0]).toMatchObject({ from: new Date(T0 - 30 * 86_400_000 + 60 * 60_000).toISOString(), to: null });
  });
  it('a resolved incident opened again does not re-read its results: the window is fixed', async () => {
    const source = fakeOf();
    function Again() {
      const [n, setN] = useState(0);
      return (
        <>
          <button type="button" onClick={() => { setN(n + 1); }}>again</button>
          <IncidentView key={n} source={source} incidentId={RESOLVED} />
        </>
      );
    }
    await mount(<Again />, OWNER, manualClock());
    const before = await screen.findByText('timeout 5000 ms');
    fireEvent.click(screen.getByRole('button', { name: 'again' }));
    await waitFor(() => { expect(before.isConnected).toBe(false); });
    expect(await screen.findByText('timeout 5000 ms')).toBeTruthy();
    expect(source.calls.results).toHaveLength(1);
  });
  it('the owner id in another case is still the signed-in member: no owner line, "Вы ведёте"', async () => {
    const rows = sampleIncidents(T0).map((r) => (r.id === ACKED ? { ...r, acked_by: ACTOR.toUpperCase() } : r));
    await openIncident(ACKED, OWNER, fakeOf({}, rows));
    expect(await screen.findByText('Вы ведёте')).toBeTruthy();
    // wait for the names, so a wrong comparison would have shown the line by now
    expect(await screen.findByText('Подтверждено: Игорь Савин')).toBeTruthy();
    expect(screen.queryByText(/^Ведёт:/)).toBeNull();
  });
  it('while the graph and the results load, both cards say so', async () => {
    const hold = new Promise<never>(() => undefined);
    const base = fakeOf();
    const source: IncidentsSource = { ...base, graph: () => hold, results: () => hold };
    await openIncident(WAITING, OWNER, source);
    const chain = await screen.findByRole('region', { name: 'Цепочка зависимостей' });
    expect(within(chain).getByRole('status').textContent).toBe('Загружаем цепочку…');
    const last = screen.getByRole('region', { name: 'Последняя ошибка' });
    expect(within(last).getByRole('status').textContent).toBe('Загружаем результаты проверки…');
  });
  it('in English', async () => {
    await openIncident(WAITING, { role: 'owner', locale: 'en' });
    const chain = await screen.findByRole('region', { name: 'Dependency chain' });
    expect(await within(chain).findByText('root cause')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Last error' })).toBeTruthy();
  });
});

describe('W4: the phone', () => {
  it('the actions stick to the bottom bar, 48px buttons with short labels; wider screens keep them in the header', async () => {
    await openIncident(WAITING, ENGINEER, fakeOf(), manualClock(), 390);
    const bar = await screen.findByRole('group', { name: 'Действия с инцидентом' });
    expect(bar.className).toContain('dz-bottom-actions');
    expect((within(bar).getByRole('button', { name: 'Беру' })).classList.contains('dz-btn-lg')).toBe(true);
    expect(within(bar).getByRole('button', { name: 'Статус' })).toBeTruthy();
    expect(within(bar).getByRole('button', { name: 'Решено' })).toBeTruthy();
    // escalate sits in the card of the escalation on a phone
    expect(within(bar).queryByRole('button', { name: /Эскалировать/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Эскалировать сейчас' })).toBeTruthy();
    cleanup();
    await openIncident(WAITING, ENGINEER, fakeOf(), manualClock(), 1440);
    const header = await screen.findByRole('group', { name: 'Действия с инцидентом' });
    expect(header.className).toContain('app-incident-actions');
    expect(within(header).getByRole('button', { name: 'Эскалировать' })).toBeTruthy();
  });
  it('the tablet keeps the actions in the header too', async () => {
    await openIncident(WAITING, ENGINEER, fakeOf(), manualClock(), 768);
    const group = await screen.findByRole('group', { name: 'Действия с инцидентом' });
    expect(group.className).toContain('app-incident-actions');
  });
});

describe('the fake stays out of production code', () => {
  it('only the demo branch of useSource imports it, behind DEV and demo mode', () => {
    const files = import.meta.glob<string>('./*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });
    const importers = Object.entries(files).filter(([name, code]) => /from '\.\/fake'|import\('\.\/fake'\)/.test(code) && !name.includes('.test'));
    expect(importers.map(([name]) => name)).toEqual(['./useSource.ts']);
    const source = files['./useSource.ts'] ?? '';
    expect(source).toContain('import.meta.env.DOZOR_DEMO_DATA');
    expect(source).not.toMatch(/^import .* from '\.\/fake'/m);
  });
});

describe('limited scope (Q-51)', () => {
  it('a limited member in their own environment may act but not publish to the status page', async () => {
    await openIncident(WAITING, { role: 'engineer', unrestricted: false });
    await screen.findByRole('button', { name: 'Беру' });
    expect(screen.getByRole('button', { name: 'Решено' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Обновить статус-страницу' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Текст для статус-страницы' })).toBeNull();
  });
  it('a limited member outside the incident environment gets no action at all', async () => {
    await openIncident(WAITING, { role: 'owner', unrestricted: false, otherEnv: true });
    await screen.findByRole('heading', { level: 1, name: TITLE });
    for (const name of [...ACTIONS, 'Добавить заметку', 'Текст для статус-страницы']) expect(screen.queryByRole('button', { name })).toBeNull();
  });
});

describe('the hint of a cancelled escalation', () => {
  const HAND = /Передать выше можно вручную/;
  it('offers "by hand" only to those who may escalate', async () => {
    await openIncident(ACKED, ENGINEER);
    await screen.findByText(/Подтверждение остановило автоматическую эскалацию/);
    expect(screen.getByText(HAND)).toBeTruthy();
  });
  it('is neutral for a viewer and for a limited member outside the environment', async () => {
    for (const who of [VIEWER, { role: 'owner', unrestricted: false, otherEnv: true }] satisfies Who[]) {
      await openIncident(ACKED, who);
      await screen.findByText(/Подтверждение остановило автоматическую эскалацию/);
      expect(screen.queryByText(HAND)).toBeNull();
      cleanup();
    }
  });
});

describe('edge cases of the countdown and the actions', () => {
  const confirmEscalate = async (): Promise<void> => {
    fireEvent.click(await screen.findByRole('button', { name: 'Эскалировать' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Эскалировать инцидент INC-147?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Эскалировать' }));
  };
  it('escalate sends the level on screen as expect_level and the page then shows the next level', async () => {
    const source = fakeOf();
    await openIncident(WAITING, ENGINEER, source);
    expect(screen.queryByText(/Уровень эскалации/)).toBeNull();
    await screen.findByRole('heading', { level: 1, name: TITLE });
    await confirmEscalate();
    await screen.findByText('Передано следующему уровню');
    expect(source.calls.writes.filter((w) => w.call === 'escalate').map((w) => w.body)).toEqual([{ expect_level: 0 }]);
    expect(await screen.findByText('Уровень эскалации: 1')).toBeTruthy();
  });
  it('a stale level is answered with the current incident: no error, no second page, the current level is shown', async () => {
    const source = fakeOf();
    await openIncident(WAITING, ENGINEER, source);
    await screen.findByRole('heading', { level: 1, name: TITLE });
    // somebody else escalated since this screen read the incident
    await source.escalate(WAITING, 'other', 0);
    const eventsBefore = source.rows().find((r) => r.id === WAITING)?.events.length;
    await confirmEscalate();
    await screen.findByText('Передано следующему уровню');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(source.rows().find((r) => r.id === WAITING)).toMatchObject({ escalation_level: 1 });
    expect(source.rows().find((r) => r.id === WAITING)?.events.length).toBe(eventsBefore);
    // the screen still showed level 0, so that is the level it sent (the other escalation is the one keyed 'other')
    expect(source.calls.writes.filter((w) => w.call === 'escalate').map((w) => ({ key: w.key === 'other' ? 'other' : 'screen', body: w.body }))).toEqual([
      { key: 'other', body: { expect_level: 0 } },
      { key: 'screen', body: { expect_level: 0 } },
    ]);
    expect(await screen.findByText('Уровень эскалации: 1')).toBeTruthy();
  });
  it('the escalated sample incident has a level above zero and shows it', async () => {
    expect(sampleIncidents(T0).find((r) => r.escalated)?.escalation_level).toBeGreaterThan(0);
    await openIncident(uuid(4), ENGINEER);
    expect(await screen.findByText('Уровень эскалации: 1')).toBeTruthy();
  });
  it('a manual incident is labelled, an automatic one is not', async () => {
    const rows = sampleIncidents(T0).map((r) => (r.id === WAITING ? { ...r, manual: true } : r));
    await openIncident(WAITING, ENGINEER, fakeOf({}, rows));
    expect(await screen.findByText('Создан вручную')).toBeTruthy();
    cleanup();
    await openIncident(ACKED, ENGINEER);
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByText('Создан вручную')).toBeNull();
  });
  it('the manual label is in English too', async () => {
    const rows = sampleIncidents(T0).map((r) => (r.id === WAITING ? { ...r, manual: true } : r));
    await openIncident(WAITING, { role: 'engineer', locale: 'en' }, fakeOf({}, rows));
    expect(await screen.findByText('Created manually')).toBeTruthy();
  });
  it('an escalate_at already past at load says "escalating" at once and re-reads once', async () => {
    const rows = sampleIncidents(T0).map((r) => (r.id === WAITING ? { ...r, escalate_at: new Date(T0 - 60_000).toISOString() } : r));
    const source = fakeOf({}, rows);
    await openIncident(WAITING, OWNER, source);
    expect(await screen.findByText('идёт эскалация')).toBeTruthy();
    expect(screen.queryByRole('timer')).toBeNull();
    await waitFor(() => { expect(source.calls.gets).toHaveLength(2); });
  });
  it('a double tap on the sticky Ack sends one request', async () => {
    const source = fakeOf();
    await openIncident(WAITING, ENGINEER, source, manualClock(), 390);
    const bar = await screen.findByRole('group', { name: 'Действия с инцидентом' });
    const ack = within(bar).getByRole('button', { name: 'Беру' });
    fireEvent.click(ack);
    fireEvent.click(ack);
    await screen.findByText('Инцидент ваш, эскалация отменена');
    expect(source.calls.writes.filter((w) => w.call === 'ack')).toHaveLength(1);
  });
  it('an acknowledged incident on a phone offers the manual escalation in its card and reads sensibly', async () => {
    await openIncident(ACKED, ENGINEER, fakeOf(), manualClock(), 390);
    expect(await screen.findByRole('button', { name: 'Эскалировать сейчас' })).toBeTruthy();
    expect(screen.getByText('отменена')).toBeTruthy();
    expect(screen.getByText(/Передать выше можно вручную/)).toBeTruthy();
  });
  it('the "time ran out" message goes away when the incident is acknowledged', async () => {
    const rows = sampleIncidents(T0).map((r) => (r.id === WAITING ? { ...r, escalate_at: new Date(T0 - 1000).toISOString() } : r));
    await openIncident(WAITING, ENGINEER, fakeOf({}, rows));
    await screen.findByText('Время подтверждения вышло, эскалация идёт.');
    fireEvent.click(screen.getByRole('button', { name: 'Беру' }));
    await waitFor(() => { expect(screen.queryByText('Время подтверждения вышло, эскалация идёт.')).toBeNull(); });
  });
});

function BadgeProbe() {
  const n = useOpenBadge();
  return <p data-testid="badge">{n === undefined ? 'none' : String(n)}</p>;
}

async function badgeWith(respond: (url: URL) => Response) {
  const calls: URL[] = [];
  const fetchFn: typeof fetch = (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'http://localhost');
    if (url.searchParams.get('limit') !== '100') calls.push(url); // not the shell's own read of the open incidents (T-559 card, limit 100)
    return Promise.resolve(respond(url));
  };
  probe.node = <BadgeProbe />;
  await renderApp({ path: '/probe', fake: { snapshot: snapshotWithRole('owner') }, boot: { loaders: probeLoaders, fetch: fetchFn } });
  return calls;
}

const page = (items: number, next: string | null) => new Response(JSON.stringify({ items: Array.from({ length: items }, (_, i) => ({ id: i })), next_cursor: next }), { status: 200, headers: { 'Content-Type': 'application/json' } });

describe('navigation badge hook', () => {
  it('sums the two open statuses; a full page is read as its lower bound', async () => {
    const calls = await badgeWith((url) => (url.searchParams.get('status') === 'triggered' ? page(3, 'more') : page(2, null)));
    await waitFor(() => { expect(screen.getByTestId('badge').textContent).toBe('5'); });
    expect(calls.map((c) => c.searchParams.get('status')).sort()).toEqual(['acknowledged', 'triggered']);
    expect(calls.every((c) => c.pathname.endsWith('/incidents') && c.searchParams.get('limit') === '200')).toBe(true);
  });
  it('shows nothing at zero and nothing on an error', async () => {
    await badgeWith(() => page(0, null));
    await waitFor(() => { expect(screen.getByTestId('badge').textContent).toBe('none'); });
    cleanup();
    await badgeWith(() => new Response(JSON.stringify({ code: 'forbidden', message: 'no' }), { status: 403, headers: { 'Content-Type': 'application/json' } }));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('badge').textContent).toBe('none');
  });
});

describe('small rules', () => {
  const base = sampleIncidents(T0)[0] as IncidentRecord;
  it('badge pages: counts items and notices a next cursor; garbage is an error', () => {
    expect(readBadgePage({ items: [1, 2], next_cursor: null })).toEqual({ count: 2, more: false });
    expect(readBadgePage({ items: [1], next_cursor: 'c' })).toEqual({ count: 1, more: true });
    expect(() => readBadgePage({ nope: 1 })).toThrow(TypeError);
  });
  it('a duplicate across pages keeps the copy that is further along, then the later acked_at', () => {
    const triggered = { ...base, status: 'triggered', acked_at: null };
    const acked = { ...base, status: 'acknowledged', acked_at: '2026-12-03T03:00:00.000Z' };
    const later = { ...acked, acked_at: '2026-12-03T03:10:00.000Z' };
    expect(preferred(acked, triggered)).toBe(true);
    expect(preferred(triggered, acked)).toBe(false);
    expect(preferred(later, acked)).toBe(true);
  });
  it('idempotency_in_progress is an unknown outcome', () => {
    expect(readServerProblem(new ApiError({ code: 'idempotency_in_progress', status: 409, message: 'x' })).kind).toBe('unknown');
    expect(readServerProblem(new ApiError({ code: 'conflict', status: 409, message: 'x' })).kind).toBe('stale');
  });
});
