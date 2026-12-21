// Prototype 1 of the handoff (screenshots 19-23, "Dozor - прототип.dc.html"): a check fails -> incident -> alert -> «Беру» -> «Решено».
// The local stand has no public network, and cloud checks reach public addresses only, so the failing check is a heartbeat
// (cron every minute, grace 0) that the test fails with `/fail` pings: the worker's heartbeat sweep judges the fire, the incident
// engine opens the incident, the notifier mails the alert to an email channel routed for critical events. The phone steps (21, 23)
// become the alert mail and the web incident page (no iOS here).
import { api, expect, heartbeatCheck, itemsOf, mailTo, signUpWithCompany, test } from './support/fixtures';

interface Incident {
  id: string;
  status: string;
}

test('outage: heartbeat fails -> incident on the overview -> alert mail -> «Беру» -> «Решено» (19-22)', async ({
  page,
  qa,
  bridgeState,
  request,
}) => {
  const { email } = await signUpWithCompany(page, bridgeState, 'outage');

  const { pingPath } =
    await test.step('setup: service "gateway" with a heartbeat check, flapping 1 of 1, an email channel for alerts', async () => {
      const check = await heartbeatCheck(page, bridgeState, 'gateway');
      // G2 "Подавление шума": one failed round opens the incident, so the test waits for one cron fire, not two.
      const rules = await api<{ defaults: Record<string, unknown>; overrides: unknown[] }>(
        page,
        bridgeState,
        'GET',
        '/alert-rules',
      );
      await api(page, bridgeState, 'PUT', '/alert-rules', { ...rules, defaults: { ...rules.defaults, flap_n: 1, flap_m: 1 } });
      // G3: an email channel to the person, routed for critical events and recoveries (without one nobody is told, D10 of T-375)
      const channel = await api<{ id: string }>(page, bridgeState, 'POST', '/channels', {
        name: 'Дежурная почта',
        type: 'email',
        enabled: true,
        config: { addresses: [email] },
      });
      await api(page, bridgeState, 'PUT', '/routes', {
        routes: ['critical', 'escalation', 'recovery'].map((event) => ({ event, channel_id: channel.id })),
      });
      return check;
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
          const open = itemsOf(
            await api<{ items?: Incident[] } | Incident[]>(page, bridgeState, 'GET', '/incidents?status=triggered'),
          );
          found = open[0] ?? null;
          return found !== null;
        },
        { message: 'an incident opens', timeout: 4 * 60_000, intervals: [2_000] },
      )
      .toBe(true);
    return found as unknown as Incident;
  });

  await test.step('20 overview during the outage: one open incident, the banner leads to it', async () => {
    await page.goto('/');
    await expect(page.getByRole('region', { name: 'Ключевые показатели' })).toContainText(/Открытые инциденты\s*1/);
    // the banner names the check and the incident number and links to the incident (by its number, INC-n)
    await expect(page.getByText(/gateway · heartbeat/).first()).toBeVisible();
    const banner = page.getByRole('link', { name: /^Открыть (инцидент|INC-\d+)$/ });
    await expect(banner).toBeVisible();
    await qa.screen('overview-outage');
    await banner.click();
    await expect(page).toHaveURL(new RegExp(`/incidents/(INC-\\d+|${incident.id})$`));
    // D13 (T-375), kept RED on purpose: the banner links to /incidents/INC-n, and that page answers "Такого инцидента нет или у вас
    // нет доступа". Not a known-defect annotation: the test fails until T-375 fixes it. Soft, so the journey goes on from the
    // incident's own address.
    await expect.soft(page.getByRole('heading', { level: 1 }), 'the banner opens the incident page').toContainText('gateway');
    await page.goto(`/incidents/${incident.id}`);
  });

  await test.step('21 (web/mail equivalent of the phone alert) the on-call person gets the alert of "gateway"', async () => {
    // An email channel is routed for critical events (setup above), so a missing mail is a real failure. Soft: the journey goes on.
    const mail = await mailTo(email, /gateway/i, 90_000).catch(() => null);
    expect.soft(mail, 'an alert mail about "gateway" reached the email channel').not.toBeNull();
  });

  await test.step('22 incident page: «Беру» acknowledges, the timeline records it', async () => {
    await expect(page.getByRole('heading', { level: 1 })).toContainText('gateway');
    await qa.screen('incident-triggered');
    await page.getByRole('group', { name: 'Действия с инцидентом' }).getByRole('button', { name: 'Беру' }).click();
    await expect
      .poll(async () => (await api<Incident>(page, bridgeState, 'GET', `/incidents/${incident.id}`)).status)
      .toBe('acknowledged');
    await expect(page.getByRole('list', { name: 'Хронология' })).toContainText('Вы подтвердили');
    await expect(page.getByRole('list', { name: 'Хронология' })).toContainText(/MTTA \d+:\d{2}/);
    await qa.screen('incident-acknowledged');
  });

  await test.step('«Решено» with its confirmation closes the incident', async () => {
    await page.getByRole('group', { name: 'Действия с инцидентом' }).getByRole('button', { name: 'Решено' }).click();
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
