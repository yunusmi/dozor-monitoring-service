import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import type { IncidentEventRecord } from './contract';
import { Events } from './Events';
import { manualClock, mount, T0, type Who } from './harness.test-utils';

afterEach(() => {
  cleanup();
  expect(takeUnexpectedErrors()).toEqual([]);
});

function resolved(reason: string): IncidentEventRecord[] {
  return [{ id: '00000000-0000-4000-8000-000000000001', at: new Date(T0).toISOString(), type: 'resolved', actor_id: null, data: { reason } }];
}

async function show(reason: string, who: Who) {
  await mount(<Events events={resolved(reason)} number={1} userId="u" />, who, manualClock());
}

describe('Events: escalation', () => {
  const escalated = (data: Record<string, number | string>): IncidentEventRecord[] => [{ id: '00000000-0000-4000-8000-000000000002', at: new Date(T0).toISOString(), type: 'escalated', actor_id: null, data }];
  it('reads the 0-based data.index of the API as the level a person counts', async () => {
    await mount(<Events events={escalated({ index: 1, trigger: 'timer' })} number={1} userId="u" />, { role: 'owner', locale: 'ru' }, manualClock());
    expect(await screen.findByText('Эскалация на уровень 2')).toBeTruthy();
  });
  it('says only "escalation" when the event has no index', async () => {
    await mount(<Events events={escalated({ trigger: 'timer' })} number={1} userId="u" />, { role: 'owner', locale: 'en' }, manualClock());
    expect(await screen.findByText('Escalation')).toBeTruthy();
  });
});

describe('Events: the reason of a resolved incident', () => {
  it('says in Russian that the environment was archived', async () => {
    await show('environment_archived', { role: 'owner', locale: 'ru' });
    expect(await screen.findByText('Закрыт: окружение архивировано')).toBeTruthy();
  });

  it('says in English that the environment was archived', async () => {
    await show('environment_archived', { role: 'owner', locale: 'en' });
    expect(await screen.findByText('Closed: the environment was archived')).toBeTruthy();
  });

  it('shows no archive text for another reason', async () => {
    await show('manual', { role: 'owner', locale: 'ru' });
    expect(await screen.findByText('Закрыт вручную')).toBeTruthy();
    expect(screen.queryByText('Закрыт: окружение архивировано')).toBeNull();
  });
});
