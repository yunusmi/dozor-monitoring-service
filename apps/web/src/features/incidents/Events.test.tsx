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
