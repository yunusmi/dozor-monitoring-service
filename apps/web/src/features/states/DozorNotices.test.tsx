import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { snapshotWithRole, takeUnexpectedErrors } from '../../app/test/helpers';
import { renderProbe, type RoleOptions } from '../search/probe.test-utils';
import { DozorNotices } from './DozorNotices';
import { createFakeNoticeSource, sampleNotices, type FakeNotices } from './fakeNotices';
import { INTERIM_NOTICE_PARAMS, type ChannelProblemSignal, type NoticeParams } from './notices';

const NOW = Date.parse('2026-12-14T12:00:00Z');
const REGION = 'Состояние Dozor';
/** The environments of the test company: the agents of the sample belong to all of them, so to the one in view. */
const ENV_IDS = (snapshotWithRole('owner').companies[0]?.environments ?? []).map((e) => e.id);

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});

const problem = (n: number, over: Partial<ChannelProblemSignal> = {}): ChannelProblemSignal => ({
  channelId: `00000000-0000-4000-8000-00000000000${String(n)}`,
  name: `chat-${String(n)}`,
  problem: 'bot_removed',
  queued: 3,
  expiresInMin: 60,
  ...over,
});

function mount(source: FakeNotices, role: RoleOptions, params: NoticeParams = INTERIM_NOTICE_PARAMS) {
  return renderProbe(<DozorNotices source={source} now={() => NOW} params={params} />, role);
}

describe('X8: the Telegram banner fed by GET /telegram/problems', () => {
  it('a chat that refuses: an accent banner with the name, the reason, the queue and the expiry; the button for an administrator', async () => {
    const source = createFakeNoticeSource([], [], { telegram: [problem(1, { name: 'Дежурные' })] });
    const app = await mount(source, { role: 'admin', unrestrictedScope: true });
    const region = await screen.findByRole('region', { name: REGION });
    const banner = within(region).getByText('Telegram не принимает сообщения · Дежурные').closest('.dz-banner');
    expect(banner?.className).toContain('dz-banner-problem');
    expect(banner?.textContent).toContain('Бота удалили из чата. 3 алерта ждут в очереди и будут погашены через 60 мин.');
    fireEvent.click(within(region).getByRole('button', { name: 'Проверить канал' }));
    await waitFor(() => { expect(app.app.router.state.location.pathname).toBe('/settings/notifications'); });
  });

  it.each(['viewer', 'engineer', 'admin', 'owner'])('a limited %s neither reads it nor gets a banner (company-wide data, like GET /channels)', async (r) => {
    const source = createFakeNoticeSource([], [], { telegram: [problem(1)] });
    await mount(source, { role: r, unrestrictedScope: false });
    await screen.findByRole('heading', { name: 'Проба' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(source.channelCalls.telegram).toBe(0);
    expect(source.calls).toEqual({ agents: 0, secrets: 0 });
    expect(screen.queryByRole('region', { name: REGION })).toBeNull();
    expect(screen.queryByText(/Telegram/)).toBeNull();
  });

  it.each([['viewer', 0], ['engineer', 0], ['admin', 1], ['owner', 1]] as const)('an unrestricted %s sees the banner; the button only from admin up', async (r, buttons) => {
    const source = createFakeNoticeSource([], [], { telegram: [problem(1)] });
    await mount(source, { role: r, unrestrictedScope: true });
    const region = await screen.findByRole('region', { name: REGION });
    expect(within(region).getByText('Telegram не принимает сообщения · chat-1')).toBeTruthy();
    expect(within(region).queryAllByRole('button', { name: 'Проверить канал' })).toHaveLength(buttons);
    expect(source.channelCalls.telegram).toBe(1);
  });

  it('no item: no banner and no section', async () => {
    const source = createFakeNoticeSource([], [], { telegram: [] });
    await mount(source, { role: 'owner', unrestrictedScope: true });
    await screen.findByRole('heading', { name: 'Проба' });
    await waitFor(() => { expect(source.channelCalls.telegram).toBe(1); });
    await waitFor(() => { expect(source.calls).toEqual({ agents: 1, secrets: 1 }); });
    expect(screen.queryByRole('region', { name: REGION })).toBeNull();
    expect(screen.queryByText(/Telegram/)).toBeNull();
  });

  it('a read that fails shows no banner and no error of its own (retried once, then left to the next poll)', async () => {
    const source = createFakeNoticeSource([], [], { telegram: [problem(1)], fail: (call) => (call === 'telegram' ? new ApiError({ code: 'internal', status: 500, message: 'boom' }) : null) });
    await mount(source, { role: 'owner', unrestrictedScope: true });
    await screen.findByRole('heading', { name: 'Проба' });
    await waitFor(() => { expect(source.channelCalls.telegram).toBe(2); }, { timeout: 4000 });
    expect(screen.queryByRole('region', { name: REGION })).toBeNull();
    expect(screen.queryByText(/chat-1/)).toBeNull();
  });

  it('more channels than the cap: the first ones in the order of the API, the rest counted in one line', async () => {
    const source = createFakeNoticeSource([], [], { telegram: [problem(1), problem(2), problem(3), problem(4), problem(5)] });
    await mount(source, { role: 'viewer', unrestrictedScope: true });
    const region = await screen.findByRole('region', { name: REGION });
    expect(within(region).getAllByText(/^Telegram не принимает/).map((x) => x.textContent)).toEqual([
      'Telegram не принимает сообщения · chat-1',
      'Telegram не принимает сообщения · chat-2',
      'Telegram не принимает сообщения · chat-3',
    ]);
    expect(within(region).getByText('Ещё 2 канала Telegram не принимают сообщения')).toBeTruthy();
  });

  it('a cap of 0 still says how many channels refuse', async () => {
    const source = createFakeNoticeSource([], [], { telegram: [problem(1)] });
    await mount(source, { role: 'viewer', unrestrictedScope: true }, { ...INTERIM_NOTICE_PARAMS, maxChannels: 0 });
    const region = await screen.findByRole('region', { name: REGION });
    expect(within(region).queryByText(/^Telegram не принимает/)).toBeNull();
    expect(within(region).getByText('Ещё 1 канал Telegram не принимает сообщения')).toBeTruthy();
  });

  it('a cap of 0 agents still says how many agents are offline (the section shows with the count alone)', async () => {
    const sample = sampleNotices(NOW, ENV_IDS);
    const source = createFakeNoticeSource(sample.agents, [], {});
    await mount(source, { role: 'viewer', unrestrictedScope: true }, { ...INTERIM_NOTICE_PARAMS, maxAgents: 0 });
    const region = await screen.findByRole('region', { name: REGION });
    expect(within(region).getByText('Ещё 1 агент не на связи')).toBeTruthy();
    expect(within(region).queryByText(/^Агент /)).toBeNull();
    expect(region.querySelectorAll('.dz-banner')).toHaveLength(0);
  });

  it('the order of the mockup: agent, Telegram, secret', async () => {
    const sample = sampleNotices(NOW, ENV_IDS);
    const source = createFakeNoticeSource(sample.agents, sample.secrets, { telegram: sample.telegram });
    await mount(source, { role: 'owner', unrestrictedScope: true });
    const region = await screen.findByRole('region', { name: REGION });
    await within(region).findByText(/^Секрет /);
    await within(region).findByText(/^Агент /);
    const titles = [...region.querySelectorAll('.dz-banner')].map((b) => b.textContent);
    expect(titles).toHaveLength(3);
    expect(titles[0]).toContain('Агент dev-box не на связи 14 мин');
    expect(titles[1]).toContain('Telegram не принимает сообщения · Дежурные');
    expect(titles[1]).toContain('Бота удалили из чата. 3 алерта ждут в очереди и будут погашены через 60 мин.');
    expect(titles[2]).toContain('Секрет yc-root-ca истекает через 20 дней');
  });

  it('English', async () => {
    const source = createFakeNoticeSource([], [], { telegram: [problem(1, { name: 'on-call', problem: 'chat_not_found', queued: 1, expiresInMin: 12 })] });
    await mount(source, { role: 'viewer', unrestrictedScope: true, locale: 'en' });
    const region = await screen.findByRole('region', { name: 'State of Dozor' });
    expect(within(region).getByText('Telegram does not accept messages · on-call')).toBeTruthy();
    expect(within(region).getByText('The chat was not found. 1 alert waits in the queue and will be dropped in 12 min.')).toBeTruthy();
  });
});
