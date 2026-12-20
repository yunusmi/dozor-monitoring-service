// Prototype 1 of the handoff (screenshots 19-23, "Dozor - прототип.dc.html"): a check fails -> incident -> alert -> «Беру» -> «Решено».
// The local stand has no public network, and cloud checks reach public addresses only, so the failing check is a heartbeat
// (cron every minute, grace 0) that the test fails with `/fail` pings: the worker's heartbeat sweep judges the fire, the incident
// engine opens the incident, the notifier mails the alert. The phone steps (21, 23) become the web incident page (no iOS here).
import { api, expect, mailTo, productionEnv, signUpWithCompany, test } from './support/fixtures';

interface Incident {
  id: string;
  status: string;
}

test('outage: heartbeat fails -> incident on the overview -> alert mail -> «Беру» -> «Решено» (20, 22)', async ({
  page,
  qa,
  bridgeState,
  request,
}) => {
  const { email } = await signUpWithCompany(page, bridgeState, 'outage');
  const production = await productionEnv(page, bridgeState);
  if (production === undefined) throw new Error('no production environment');

  const { pingPath } = await test.step('setup: service "gateway" with a heartbeat check, flapping 1 of 1', async () => {
    const service = await api<{ id: string }>(page, bridgeState, 'POST', '/services', {
      name: 'gateway',
      type: 'cron',
      envs: [{ env_id: production.id, base_url: null, enabled: true }],
    });
    const check = await api<{ id: string }>(page, bridgeState, 'POST', `/services/${service.id}/checks`, {
      kind: 'heartbeat',
      config: { cron: '* * * * *', tz: 'Europe/Moscow', grace_min: 0 },
      severity: 'critical',
    });
    // G2 "Подавление шума": one failed round opens the incident, so the test waits for one cron fire, not two.
    const rules = await api<{ defaults: Record<string, unknown>; overrides: unknown[] }>(
      page,
      bridgeState,
      'GET',
      '/alert-rules',
    );
    await api(page, bridgeState, 'PUT', '/alert-rules', { ...rules, defaults: { ...rules.defaults, flap_n: 1, flap_m: 1 } });
    const url = await api<{ path: string }>(page, bridgeState, 'GET', `/checks/${check.id}/heartbeat-url`);
    return { pingPath: url.path };
  });

  await test.step('19 calm overview before the outage', async () => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Обзор', level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Ключевые показатели' })).toContainText(/Открытые инциденты\s*0/);
    await qa.screen('overview-calm');
  });

  const incident = await test.step('the job reports /fail on every cron fire until the incident opens', async () => {
    let lastMinute = -1;
    let found: Incident | null = null;
    await expect
      .poll(
        async () => {
          const minute = Math.floor(Date.now() / 60_000);
          // the first fire after the check was created is the next full minute: a /fail belongs to the latest fire
          if (minute !== lastMinute && Date.now() % 60_000 > 2_000) {
            const answer = await request.post(`${pingPath}/fail`);
            expect(answer.status(), 'heartbeat /fail').toBeLessThan(300);
            lastMinute = minute;
          }
          const open = await api<{ items: Incident[] }>(page, bridgeState, 'GET', '/incidents?status=triggered');
          found = open.items[0] ?? null;
          return found !== null;
        },
        { timeout: 4 * 60_000, intervals: [2_000] },
      )
      .toBe(true);
    return found as unknown as Incident;
  });

  await test.step('20 overview during the outage: one open incident, the banner leads to it', async () => {
    await page.goto('/');
    await expect(page.getByRole('region', { name: 'Ключевые показатели' })).toContainText(/Открытые инциденты\s*1/);
    await qa.screen('overview-outage');
  });

  await test.step('21 (web/mail equivalent of the phone alert) the on-call person is alerted by mail', async () => {
    // Soft: on a fresh company the fan-out finds no channel and no contact of the person (worker log notifier.fanout_problems:
    // person_without_contact, no_channel.no_enabled_channel), so nothing is mailed; the journey goes on to «Беру» either way.
    const mail = await mailTo(email, /^(?!.*код)/i, 30_000).catch(() => null);
    expect.soft(mail, 'an alert mail reached the on-call person').not.toBeNull();
  });

  await test.step('22 incident page: «Беру» acknowledges, the timeline records it', async () => {
    await page.goto(`/incidents/${incident.id}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await qa.screen('incident-triggered');
    await page.getByRole('button', { name: 'Беру' }).first().click();
    await expect
      .poll(async () => (await api<Incident>(page, bridgeState, 'GET', `/incidents/${incident.id}`)).status)
      .toBe('acknowledged');
    await expect(page.getByText(/подтвердил/i).first()).toBeVisible();
    await qa.screen('incident-acknowledged');
  });

  await test.step('«Решено» closes the incident', async () => {
    await page.getByRole('button', { name: 'Решено' }).first().click();
    const confirm = page.getByRole('alertdialog', { name: /Закрыть инцидент/ });
    await expect(confirm).toBeVisible();
    await qa.screen('incident-resolve-dialog');
    await confirm.getByRole('button', { name: 'Решено' }).click();
    await expect
      .poll(async () => (await api<Incident>(page, bridgeState, 'GET', `/incidents/${incident.id}`)).status)
      .toBe('resolved');
    await qa.screen('incident-resolved');
  });
});
