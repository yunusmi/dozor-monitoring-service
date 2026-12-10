// The answer of GET /templates/{event}/{channel} (T-334): saved as stored, never saved as the default of core in the caller's language.
import { defaultTemplate } from '@dozor/core/notify';
import { NOTIFICATION_EVENTS, CHANNEL_TYPES } from '@dozor/contracts/common';
import { Template } from '@dozor/contracts/templates';
import { describe, expect, it } from 'vitest';
import type { Tenant } from './store.ts';
import { callerLocale, templateAnswer } from './templates.ts';

const saved = { body: 'v2 {{env.name}}', updatedAt: new Date('2026-12-10T08:00:00.000Z') };

describe('templateAnswer', () => {
  it('a saved template is answered as stored, with its updated_at, whatever the language of the caller', () => {
    for (const locale of ['ru', 'en'] as const) {
      expect(templateAnswer('critical', 'telegram', saved, locale)).toEqual({ event: 'critical', channel: 'telegram', body: 'v2 {{env.name}}', updated_at: '2026-12-10T08:00:00.000Z' });
    }
  });

  it('a never-saved template is the default of core in the caller language, updated_at null', () => {
    const ru = templateAnswer('critical', 'telegram', null, 'ru');
    const en = templateAnswer('critical', 'telegram', null, 'en');
    expect(ru).toEqual({ event: 'critical', channel: 'telegram', body: defaultTemplate('critical', 'telegram', 'ru'), updated_at: null });
    expect(ru.body).toMatch(/^<b>Критический инцидент\{\{#incident\.id\}\}/);
    expect(en.body).toMatch(/^<b>Critical incident\{\{#incident\.id\}\}/);
    expect(en.body).not.toBe(ru.body);
  });

  it('webhook and digest have no default: an empty body, updated_at null', () => {
    for (const locale of ['ru', 'en'] as const) {
      expect(templateAnswer('warning', 'webhook', null, locale)).toEqual({ event: 'warning', channel: 'webhook', body: '', updated_at: null });
      expect(templateAnswer('digest', 'email', null, locale)).toEqual({ event: 'digest', channel: 'email', body: '', updated_at: null });
    }
  });

  it('every answer of every contract event and channel fits the response contract', () => {
    for (const event of NOTIFICATION_EVENTS) {
      for (const channel of CHANNEL_TYPES) {
        for (const locale of ['ru', 'en'] as const) {
          const answer = templateAnswer(event, channel, null, locale);
          expect(Template.safeParse(answer).success).toBe(true);
          expect(answer.body === '').toBe(event === 'digest' || channel === 'webhook');
        }
      }
    }
  });
});

describe('callerLocale', () => {
  const tenantWith = (row: Record<string, unknown> | null | Error) => {
    const seen: unknown[] = [];
    const transaction = { id: 'tx' };
    const tenant = {
      transaction,
      models: {
        User: {
          findOne: (options: unknown) => {
            seen.push(options);
            return row instanceof Error ? Promise.reject(row) : Promise.resolve(row);
          },
        },
      },
    } as unknown as Tenant;
    return { tenant, seen, transaction };
  };

  it('reads users.locale of the caller in the transaction of the request', async () => {
    const t = tenantWith({ locale: 'en' });
    expect(await callerLocale(t.tenant, 'user-1')).toBe('en');
    expect(t.seen).toEqual([{ where: { id: 'user-1' }, attributes: ['locale'], transaction: t.transaction }]);
  });

  it('ru, a missing row, a null or an unknown value give Russian', async () => {
    for (const row of [{ locale: 'ru' }, null, { locale: null }, { locale: 'EN' }, { locale: 'de' }, {}]) {
      expect(await callerLocale(tenantWith(row).tenant, 'user-1')).toBe('ru');
    }
  });

  it('a database error is not swallowed', async () => {
    await expect(callerLocale(tenantWith(new Error('boom')).tenant, 'user-1')).rejects.toThrow('boom');
  });
});
