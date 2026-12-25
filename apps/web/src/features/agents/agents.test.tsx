import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../app/public';
import { takeUnexpectedErrors } from '../../app/test/helpers';
import { createFakeAgentsSource } from './fake';
import { mount, type Who } from './harness.test-utils';
import { AgentsView } from './AgentsPage';
import { DOCKER_TOKEN_STEP, HELM_TOKEN_STEP, dockerCommand, helmCommand, isCidr, parseCidrs, shellWord } from './install';
import { canManageAgents, canViewAgents } from './rules';
import { parseAgents, parseCreatedAgent, parseNotRunning } from './source';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  expect(takeUnexpectedErrors()).toEqual([]);
});
beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute('data-theme');
});

const OWNER: Who = { role: 'owner' };
const click = (el: HTMLElement) => { fireEvent.click(el); };
async function page(source = createFakeAgentsSource(), who: Who = OWNER) {
  await mount(<AgentsView source={source} />, who);
  await screen.findByRole('heading', { level: 1, name: who.locale === 'en' ? 'Agents' : 'Агенты' });
  return source;
}

describe('rules (Q-51: agents are company-level)', () => {
  it('writes need an administrator without an environment restriction', () => {
    const a = { role: 'admin', unrestrictedScope: true, environmentIds: [], companyEnvironmentIds: ['e1', 'e2'] };
    expect(canManageAgents(a)).toBe(true);
    expect(canManageAgents({ ...a, unrestrictedScope: false, environmentIds: ['e1'], companyEnvironmentIds: ['e1', 'e2'] })).toBe(false);
    expect(canManageAgents({ ...a, role: 'engineer' })).toBe(false);
    expect(canManageAgents({ ...a, role: 'nobody' })).toBe(false);
    expect(canViewAgents({ ...a, role: 'viewer' })).toBe(true);
    expect(canViewAgents({ role: 'viewer', unrestrictedScope: false, environmentIds: ['e1'], companyEnvironmentIds: ['e1', 'e2'] })).toBe(false);
  });
});

describe('install commands (infra/agent/README.md)', () => {
  const input = { name: 'acme-dc-1', region: 'ru' as const, allowCidrs: ['10.0.0.0/8', '192.168.1.0/24'], discoveryCidrs: null };
  it('single destination uses the panel origin for Docker and Helm', () => {
    const target = { name: input.name, allowCidrs: input.allowCidrs, discoveryCidrs: null, url: 'https://panel.example.test:8443' };
    expect(dockerCommand(target)).toContain('-e DOZOR_URL=https://panel.example.test:8443');
    expect(dockerCommand(target)).not.toContain('DOZOR_REGION');
    expect(helmCommand(target)).toContain('--set url=https://panel.example.test:8443');
    expect(helmCommand(target)).not.toContain('--set region=');
  });
  it('docker: the token is a file, the networks are required, the region is set, no discovery without consent', () => {
    const cmd = dockerCommand(input);
    expect(cmd).toContain('-e DOZOR_TOKEN_FILE=/run/secrets/dozor_token');
    expect(cmd).toContain('-e DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.1.0/24');
    expect(cmd).toContain('-e DOZOR_REGION=ru');
    expect(cmd).toContain('--read-only --cap-drop=ALL');
    expect(cmd).not.toContain('DOZOR_TOKEN=');
    expect(cmd).not.toContain('DISCOVERY');
  });
  it('the token step is its own one-liner that works in bash and zsh, and the run steps carry no prompt', () => {
    for (const step of [DOCKER_TOKEN_STEP, HELM_TOKEN_STEP]) {
      expect(step).not.toContain('\n');
      expect(step.startsWith("bash -c '")).toBe(true);
      expect(step).toContain('read -rs -p');
      expect(step).not.toContain('docker run');
      expect(step).not.toContain('helm install');
    }
    expect(DOCKER_TOKEN_STEP).toContain('umask 077');
    // a failed read (Ctrl-D) must not leave an empty token file or Secret: the write is chained with &&, never with ;
    expect(DOCKER_TOKEN_STEP).toContain('read -rs -p "Agent token: " t && printf');
    expect(HELM_TOKEN_STEP).toContain('read -rs -p "Agent token: " t && printf');
    expect(DOCKER_TOKEN_STEP).toContain("' && sudo chown 65532:65532 dozor-agent.token");
    expect(dockerCommand(input)).not.toContain('sudo');
    expect(HELM_TOKEN_STEP).toContain('--from-file=token=/dev/stdin');
    expect(dockerCommand(input)).not.toContain('read ');
    expect(helmCommand(input)).not.toContain('read ');
    expect(helmCommand(input)).not.toContain('kubectl');
  });
  it('discovery appears only with a consent and its networks', () => {
    expect(dockerCommand({ ...input, discoveryCidrs: ['10.0.4.0/24'] })).toContain('-e DOZOR_DISCOVERY=consent');
    expect(helmCommand({ ...input, discoveryCidrs: ['10.0.4.0/24'] })).toContain('discovery.consent=true');
    expect(helmCommand(input)).not.toContain('discovery');
  });
  it('helm: secret, region and allowCidrs', () => {
    const cmd = helmCommand(input);
    expect(cmd).toContain('--set region=ru');
    expect(cmd).toContain("--set 'allowCidrs={10.0.0.0/8,192.168.1.0/24}'");
    expect(cmd).toContain('token.existingSecret=dozor-agent-token');
  });
  it('an agent name with a quote cannot break out of the shell word', () => {
    expect(shellWord("a'; rm -rf /")).toBe("'a'\\''; rm -rf /'");
    expect(dockerCommand({ ...input, name: 'x y' })).toContain("-e AGENT_NAME='x y'");
  });
  it('CIDR parsing', () => {
    expect(isCidr('10.0.0.0/8')).toBe(true);
    expect(isCidr('10.0.0.0/33')).toBe(false);
    expect(isCidr('300.0.0.0/8')).toBe(false);
    expect(isCidr('fd00::/8')).toBe(true);
    expect(isCidr('10.0.0.0')).toBe(false);
    expect(parseCidrs('10.0.0.0/8, bad\n10.0.0.0/8').invalid).toEqual(['bad']);
    expect(parseCidrs('10.0.0.0/8, bad\n10.0.0.0/8').cidrs).toEqual(['10.0.0.0/8']);
  });
});

describe('source parsing', () => {
  const UUID = '5b1f6f3a-8d3e-4c63-9a52-0d3b6f1c2a11';
  const agent = { id: UUID, name: 'a', version: null, env_ids: [UUID], last_seen_at: null, ip: null, status: 'online' };
  it('keeps an unknown status as a string and splits the token off', () => {
    expect(parseAgents([{ ...agent, status: 'sleeping' }])[0]?.status).toBe('sleeping');
    const issued = parseCreatedAgent({ agent, token: 'dz_agent_SECRET', install: { docker: 'd', helm: 'h', binary: 'b' } });
    expect(issued.token).toBe('dz_agent_SECRET');
    expect(JSON.stringify(issued.agent)).not.toContain('SECRET');
  });
  it('not-running checks: a list or {items}; garbage is an error', () => {
    const row = { id: 'c1', name: 'n', service_name: 's', reason: 'agent_removed' };
    expect(parseNotRunning([row])).toHaveLength(1);
    expect(parseNotRunning({ items: [row] })[0]?.serviceName).toBe('s');
    expect(() => parseNotRunning({ nope: 1 })).toThrow();
  });
});

describe('T3 agents', () => {
  it('lists agents: grey when online, a problem state when the connection is lost', async () => {
    await page();
    const table = await screen.findByRole('table', { name: 'Агенты' });
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['Агент', 'Окружения', 'На связи', 'Состояние', 'Действия']);
    const dev = screen.getByText('dev-box').closest('tr') as HTMLElement;
    expect(within(dev).getByText('Нет связи')).toBeTruthy();
    expect(within(screen.getByText('acme-dc-1').closest('tr') as HTMLElement).getAllByText('На связи').length).toBeGreaterThan(0);
    expect(screen.getByText('3 агента')).toBeTruthy();
  });

  it('Q-62: a check left without its agent stays listed as not running, with the reason', async () => {
    await page();
    const table = await screen.findByRole('table', { name: 'Проверки без агента' });
    const row = within(table).getByText('postgres :5432').closest('tr') as HTMLElement;
    expect(within(row).getByText('Не работает')).toBeTruthy();
    expect(within(row).getByText('агент удалён')).toBeTruthy();
  });

  it('T-353/T-368: a check paused by a revoked domain says so in ru and en; a reason newer than this client is still unknown', async () => {
    const notRunning = [
      { id: 'c1000000-0000-4000-8000-000000000001', name: 'GET /health', serviceName: 'shop', reason: 'domain_revoked' },
      { id: 'c1000000-0000-4000-8000-000000000002', name: 'GET /ping', serviceName: 'shop', reason: 'quota_gone' },
    ];
    await page(createFakeAgentsSource({ notRunning }));
    let table = await screen.findByRole('table', { name: 'Проверки без агента' });
    expect(within(within(table).getByText('GET /health').closest('tr') as HTMLElement).getByText('подтверждение домена отозвано')).toBeTruthy();
    expect(within(within(table).getByText('GET /health').closest('tr') as HTMLElement).queryByText('причина неизвестна')).toBeNull();
    expect(within(within(table).getByText('GET /ping').closest('tr') as HTMLElement).getByText('причина неизвестна')).toBeTruthy();
    cleanup();
    await page(createFakeAgentsSource({ notRunning }), { role: 'owner', locale: 'en' });
    table = await screen.findByRole('table', { name: 'Checks without an agent' });
    expect(within(within(table).getByText('GET /health').closest('tr') as HTMLElement).getByText('domain confirmation revoked')).toBeTruthy();
  });

  it('T-167: when the server has more checks that run nowhere than it sent, the list says only the first are shown', async () => {
    const notRunning = [{ id: 'c1000000-0000-4000-8000-000000000001', name: 'GET /health', serviceName: 'shop', reason: 'agent_offline' }];
    await page(createFakeAgentsSource({ notRunning, notRunningTruncated: true }));
    await screen.findByRole('table', { name: 'Проверки без агента' });
    expect(screen.getByText('Показана 1 проверка: остальные появятся в списке, когда показанные снова заработают.')).toBeTruthy();
    cleanup();
    await page(createFakeAgentsSource({ notRunning }));
    await screen.findByRole('table', { name: 'Проверки без агента' });
    expect(screen.queryByText(/Показан/)).toBeNull();
  });

  it.each([
    ['ru', 3, 'Показаны 3 проверки: остальные появятся в списке, когда показанные снова заработают.'],
    ['ru', 5, 'Показаны 5 проверок: остальные появятся в списке, когда показанные снова заработают.'],
    ['ru', 21, 'Показана 21 проверка: остальные появятся в списке, когда показанные снова заработают.'],
    ['en', 1, '1 check is shown: the rest appear in the list as it runs again.'],
    ['en', 2, '2 checks are shown: the rest appear in the list as these run again.'],
  ] as const)('T-167: the "first shown" note is a plural form (%s, %i)', async (locale, count, text) => {
    const notRunning = Array.from({ length: count }, (_, i) => ({ id: `c1000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, name: `GET /h${String(i)}`, serviceName: 'shop', reason: 'agent_offline' as const }));
    await page(createFakeAgentsSource({ notRunning, notRunningTruncated: true }), { role: 'owner', locale });
    await screen.findByRole('table', { name: locale === 'en' ? 'Checks without an agent' : 'Проверки без агента' });
    expect(screen.getByText(text)).toBeTruthy();
  });

  it('removing an agent asks, keeps Cancel first, and the checks appear as not running', async () => {
    const source = createFakeAgentsSource({ notRunning: [] });
    await page(source);
    click(await screen.findByRole('button', { name: 'Удалить агента dev-box' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/не удаляются/)).toBeTruthy();
    click(within(dialog).getByRole('button', { name: 'Удалить агента' }));
    await waitFor(() => { expect(screen.queryByRole('alertdialog')).toBeNull(); });
    await screen.findByText('Агент удалён: dev-box');
    expect(source.agents.map((a) => a.name)).not.toContain('dev-box');
    await screen.findByRole('table', { name: 'Проверки без агента' });
  });

  it('a failed removal keeps the dialog and says it may already be done when the answer is lost', async () => {
    const lost = new ApiError({ code: 'unknown_code', status: 0, message: 'x', mayHaveBeenApplied: true });
    await page(createFakeAgentsSource({ fail: (c) => (c === 'deleteAgent' ? lost : null) }));
    click(await screen.findByRole('button', { name: 'Удалить агента dev-box' }));
    click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Удалить агента' }));
    expect(await screen.findByText(/могло уже выполниться/)).toBeTruthy();
  });

  it('enrolment: the token is shown once with commands that keep it in a file, then it is gone', async () => {
    const source = createFakeAgentsSource({ tokenValue: 'dz_agent_ONLYONCE' });
    const app = await mount(<AgentsView source={source} />, OWNER);
    await screen.findByRole('heading', { level: 1, name: 'Агенты' });
    click(await screen.findByRole('button', { name: 'Подключить агента' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByLabelText('Регион Dozor')).toBeNull();
    fireEvent.change(within(dialog).getByLabelText(/Имя агента/), { target: { value: 'acme-dc-9' } });
    click(await within(dialog).findByRole('checkbox', { name: 'production' }));
    fireEvent.change(within(dialog).getByLabelText(/Доступные сети/), { target: { value: '10.0.0.0/8' } });
    expect(within(dialog).queryByLabelText(/Сети для поиска/)).toBeNull();
    click(within(dialog).getByRole('button', { name: 'Создать токен' }));
    const reveal = await screen.findByRole('dialog', { name: 'Агент acme-dc-9 создан' });
    expect(within(reveal).getByText('dz_agent_ONLYONCE')).toBeTruthy();
    expect(within(reveal).getByText(/DOZOR_ALLOW_CIDRS=10.0.0.0\/8/)).toBeTruthy();
    expect(reveal.textContent).not.toMatch(/DOZOR_TOKEN=/);
    // two blocks: the token line alone (step 1), then the run command (step 2)
    expect(within(reveal).getByText(/Шаг 1\. Сохраните токен: выполните ОТДЕЛЬНО/)).toBeTruthy();
    const step1 = within(reveal).getByLabelText('Шаг 1: сохранить токен в файл');
    expect(step1.textContent).toBe(DOCKER_TOKEN_STEP);
    expect(step1.textContent).not.toContain('docker run');
    expect(within(reveal).getByLabelText('Шаг 2: команда установки агента в Docker').textContent).not.toContain('read ');
    // while it is open, nothing but the dialog holds it
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'debug')];
    const everything = (): string =>
      JSON.stringify({
        queries: app.app.queryClient.getQueryCache().getAll().map((q) => ({ key: q.queryKey, data: q.state.data, error: q.state.error })),
        mutations: app.app.queryClient.getMutationCache().getAll().map((m) => ({ vars: m.state.variables, data: m.state.data })),
        local: { ...localStorage },
        session: { ...sessionStorage },
        url: window.location.href,
        route: app.app.router.state.location.href,
      });
    expect(everything()).not.toContain('dz_agent_ONLYONCE');
    // Escape does not lose the token: it reminds
    fireEvent.keyDown(reveal, { key: 'Escape' });
    expect(await within(reveal).findByText(/Токен виден один раз/)).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Агент acme-dc-9 создан' })).toBeTruthy();
    click(within(reveal).getByRole('button', { name: 'Готово' }));
    await waitFor(() => { expect(screen.queryByRole('dialog')).toBeNull(); });
    expect(document.body.textContent).not.toContain('dz_agent_ONLYONCE');
    expect(everything()).not.toContain('dz_agent_ONLYONCE');
    for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain('dz_agent_ONLYONCE');
    expect(source.agents.map((a) => a.name)).toContain('acme-dc-9');
  });

  it('enrolment: the allowed networks are required and validated, discovery needs its own networks', async () => {
    const source = createFakeAgentsSource();
    await page(source);
    click(await screen.findByRole('button', { name: 'Подключить агента' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Имя агента/), { target: { value: 'x' } });
    click(await within(dialog).findByRole('checkbox', { name: 'production' }));
    fireEvent.change(within(dialog).getByLabelText(/Доступные сети/), { target: { value: 'nonsense' } });
    click(within(dialog).getByRole('checkbox', { name: /Разрешить поиск/ }));
    click(within(dialog).getByRole('button', { name: 'Создать токен' }));
    expect(await within(dialog).findByText(/Не похоже на сеть в формате CIDR: nonsense/)).toBeTruthy();
    expect(within(dialog).getByText('Укажите подсеть или снимите согласие')).toBeTruthy();
    expect(source.calls).not.toContain('createAgent');
  });

  describe('T-414: the discovery networks follow the rule of the contract, in the words of O4', () => {
    // numbers come in the locale's grouping (65 536): compared without it, as O4's tests do
    const ungrouped = (text: string | null): string => (text ?? '').replace(/(\d)\s(?=\d)/g, '$1');
    const said = (message: string) => (_: string, el: Element | null): boolean => el !== null && el.children.length === 0 && ungrouped(el.textContent) === message;
    const ALL_PRIVATE = '10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16';
    async function form(locale: Who['locale'] = undefined, allow = '10.0.0.0/8') {
      const source = createFakeAgentsSource({ tokenValue: 'dz_agent_T414' });
      await page(source, { ...OWNER, ...(locale === undefined ? {} : { locale }) });
      click(await screen.findByRole('button', { name: locale === 'en' ? 'Connect an agent' : 'Подключить агента' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText(locale === 'en' ? /Agent name/ : /Имя агента/), { target: { value: 'acme-dc-9' } });
      click(await within(dialog).findByRole('checkbox', { name: 'production' }));
      fireEvent.change(within(dialog).getByLabelText(locale === 'en' ? /Allowed networks/ : /Доступные сети/), { target: { value: allow } });
      click(within(dialog).getByRole('checkbox', { name: locale === 'en' ? /Allow discovery/ : /Разрешить поиск/ }));
      const networks = within(dialog).getByLabelText(locale === 'en' ? /Networks to scan/ : /Сети для поиска/);
      const submit = (): void => { click(within(dialog).getByRole('button', { name: locale === 'en' ? 'Create token' : 'Создать токен' })); };
      const allowed = within(dialog).getByLabelText(locale === 'en' ? /Allowed networks/ : /Доступные сети/);
      return { source, dialog, networks, allowed, submit };
    }

    it.each([
      ['IPv6 and host bits', 'fd00::/8, 10.0.4.1/24', 'Не похоже на сеть IPv4 в формате CIDR: fd00::/8, 10.0.4.1/24'],
      ['public', '10.0.4.0/24, 8.8.8.0/24', 'Только частные сети (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10): 8.8.8.0/24'],
      ['too large', '10.0.0.0/16', 'Слишком много адресов: 65536, можно не больше 4096. Укажите подсеть поменьше, например /24.'],
      ['4097 addresses', '10.0.0.0/20 10.1.0.0/32', 'Слишком много адресов: 4097, можно не больше 4096. Укажите подсеть поменьше, например /24.'],
      ['101 networks', Array.from({ length: 101 }, (_, i) => `10.0.0.${i}/32`).join(','), 'Не больше 100 сетей'],
      ['four bad entries, cut to three', 'a b c d', 'Не похоже на сеть IPv4 в формате CIDR: a, b, c, …'],
    ])('refuses %s with the message of O4 and sends nothing', async (_, typed, message) => {
      const { source, dialog, networks, submit } = await form();
      fireEvent.change(networks, { target: { value: typed } });
      submit();
      expect(await within(dialog).findByText(said(message))).toBeTruthy();
      expect(source.calls).not.toContain('createAgent');
    });

    it('shows the rule under the field and takes the networks exactly at the limits; the consent goes to the server with them', async () => {
      const { source, dialog, networks, submit } = await form(undefined, ALL_PRIVATE);
      expect(within(dialog).getByText(said('Частная сеть IPv4, например 10.0.4.0/24; несколько — через запятую. Всего не больше 4096 адресов.'))).toBeTruthy();
      // 4096 addresses exactly, a repeat once
      fireEvent.change(networks, { target: { value: '10.0.0.0/21, 172.16.0.0/22\n192.168.0.0/22 10.0.0.0/21' } });
      submit();
      const reveal = await screen.findByRole('dialog', { name: 'Агент acme-dc-9 создан' });
      expect(source.created).toEqual([{ name: 'acme-dc-9', envIds: [expect.any(String)], discovery: { cidrs: ['10.0.0.0/21', '172.16.0.0/22', '192.168.0.0/22'] } }]);
      expect(within(reveal).getByText(/DOZOR_DISCOVERY_CIDRS=10.0.0.0\/21,172.16.0.0\/22,192.168.0.0\/22/)).toBeTruthy();
    });

    it('a corrected list clears the error; without the consent nothing about discovery is sent', async () => {
      const { source, dialog, networks, submit } = await form();
      fireEvent.change(networks, { target: { value: '8.8.8.0/24' } });
      submit();
      await within(dialog).findByText(/Только частные сети/);
      fireEvent.change(networks, { target: { value: '10.0.4.0/24' } });
      expect(within(dialog).queryByText(/Только частные сети/)).toBeNull();
      // the consent withdrawn: a bad list no longer matters and the request has no discovery
      fireEvent.change(networks, { target: { value: 'fd00::/8' } });
      click(within(dialog).getByRole('checkbox', { name: /Разрешить поиск/ }));
      submit();
      await screen.findByRole('dialog', { name: 'Агент acme-dc-9 создан' });
      expect(source.created).toEqual([{ name: 'acme-dc-9', envIds: [expect.any(String)], discovery: null }]);
    });

    it('I-1: refuses a network no allowed network contains, as three and "…", and sends nothing', async () => {
      const { source, dialog, networks, allowed, submit } = await form();
      fireEvent.change(networks, { target: { value: '10.0.4.0/24, 192.168.1.0/24, 172.16.0.0/24, 100.64.0.0/24, 172.17.0.0/24' } });
      submit();
      expect(await within(dialog).findByText('Сеть не входит в доступные сети: 192.168.1.0/24, 172.16.0.0/24, 100.64.0.0/24, …')).toBeTruthy();
      expect(within(dialog).getByLabelText(/Сети для поиска/).getAttribute('aria-invalid')).toBe('true');
      expect(source.calls).not.toContain('createAgent');
      // only partly inside an allowed network is outside too: the agent would scan half of it
      fireEvent.change(allowed, { target: { value: '10.0.4.0/25' } });
      fireEvent.change(networks, { target: { value: '10.0.4.0/24' } });
      expect(await within(dialog).findByText('Сеть не входит в доступные сети: 10.0.4.0/24')).toBeTruthy();
      // widening the allowed networks by hand clears it; the form never widens them itself
      fireEvent.change(allowed, { target: { value: '10.0.4.0/24' } });
      await waitFor(() => { expect(within(dialog).queryByText(/Сеть не входит в доступные сети/)).toBeNull(); });
    });

    it('I-1: a network inside an allowed one is taken and goes into the command; the allowed networks stay as typed', async () => {
      const { source, networks, submit } = await form(undefined, '10.0.0.0/8, 192.168.1.0/24');
      fireEvent.change(networks, { target: { value: '10.0.4.0/24 192.168.1.0/24' } });
      submit();
      const reveal = await screen.findByRole('dialog', { name: 'Агент acme-dc-9 создан' });
      expect(source.created[0]?.discovery).toEqual({ cidrs: ['10.0.4.0/24', '192.168.1.0/24'] });
      const run = within(reveal).getByLabelText('Шаг 2: команда установки агента в Docker').textContent;
      expect(run).toContain('DOZOR_DISCOVERY_CIDRS=10.0.4.0/24,192.168.1.0/24');
      expect(run).toContain('DOZOR_ALLOW_CIDRS=10.0.0.0/8,192.168.1.0/24 ');
    });

    it('refuses the list POST /agents would refuse (allow_too_many), even inside the allowed networks, with the message of O4', async () => {
      // T3 sends the consent to POST /agents, whose contract refuses 99 networks outside its default allow list with a 400
      const { source, dialog, networks, submit } = await form(undefined, ALL_PRIVATE);
      fireEvent.change(networks, { target: { value: Array.from({ length: 99 }, (_, i) => `172.16.0.${i}/32`).join(',') } });
      submit();
      expect(await within(dialog).findByText(said('Сетей вне 10.0.0.0/8, 192.168.0.0/16 — 99, можно не больше 98: больше агент не примет в список доступных сетей. Объедините их в подсеть побольше.'))).toBeTruthy();
      expect(source.calls).not.toContain('createAgent');
      expect(source.created).toEqual([]);
    });

    it('in English, the words of O4 too', async () => {
      const { dialog, networks, submit } = await form('en');
      fireEvent.change(networks, { target: { value: '10.0.4.0/24, 8.8.8.0/24' } });
      submit();
      expect(await within(dialog).findByText('Private networks only (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10): 8.8.8.0/24')).toBeTruthy();
      fireEvent.change(networks, { target: { value: '' } });
      expect(await within(dialog).findByText('Enter a subnet or withdraw the consent')).toBeTruthy();
      fireEvent.change(networks, { target: { value: '192.168.1.0/24' } });
      expect(await within(dialog).findByText('Not inside the allowed networks: 192.168.1.0/24')).toBeTruthy();
    });
  });

  it('limited members see nothing and nothing is requested; viewers cannot change', async () => {
    const hidden = createFakeAgentsSource();
    await mount(<AgentsView source={hidden} />, { role: 'admin', unrestrictedScope: false });
    expect(await screen.findByText(/без ограничения по окружениям/)).toBeTruthy();
    expect(hidden.calls).toEqual([]);
    cleanup();
    const viewer = await page(createFakeAgentsSource(), { role: 'viewer' });
    expect(screen.queryByRole('button', { name: 'Подключить агента' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Удалить агента/ })).toBeNull();
    expect(viewer.calls).toContain('listAgents');
  });

  it('a 403 on the list shows the forbidden screen, not a retry', async () => {
    const denied = new ApiError({ code: 'forbidden', status: 403, message: 'no' });
    await mount(<AgentsView source={createFakeAgentsSource({ fail: (c) => (c === 'listAgents' ? denied : null) })} />, OWNER);
    expect(await screen.findByRole('heading', { name: /доступ|Нет доступа|запрещ/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Повторить' })).toBeNull();
  });

  it('X7: an empty list says what agents are for, and its one step opens the connect dialog for an administrator', async () => {
    await page(createFakeAgentsSource({ agents: [], notRunning: [] }));
    const empty = (await screen.findByRole('heading', { level: 2, name: 'Агентов нет' })).closest('section');
    if (empty === null) throw new Error('no empty state');
    expect(empty.textContent).toContain('Чтобы проверять внутренние Postgres, Redis и RabbitMQ, запустите агента в своей сети.');
    // one step only: the header does not repeat it
    expect(screen.getAllByRole('button', { name: 'Подключить агента' })).toHaveLength(1);
    click(within(empty).getByRole('button', { name: 'Подключить агента' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('X7 for a member who may not connect agents: the same words, no step, and the note who can', async () => {
    await page(createFakeAgentsSource({ agents: [], notRunning: [] }), { role: 'viewer' });
    const empty = (await screen.findByRole('heading', { level: 2, name: 'Агентов нет' })).closest('section');
    if (empty === null) throw new Error('no empty state');
    expect(within(empty).queryByRole('button')).toBeNull();
    expect(screen.getByText('Подключать и удалять агентов могут владелец и админ.')).toBeTruthy();
  });

  it('X7 in English', async () => {
    await page(createFakeAgentsSource({ agents: [], notRunning: [] }), { role: 'owner', locale: 'en' });
    const empty = (await screen.findByRole('heading', { level: 2, name: 'No agents' })).closest('section');
    if (empty === null) throw new Error('no empty state');
    expect(empty.textContent).toContain('To check internal Postgres, Redis and RabbitMQ, run an agent in your network.');
    expect(within(empty).getByRole('button', { name: 'Connect an agent' })).toBeTruthy();
  });

  it('empty and error states, English plurals', async () => {
    await page(createFakeAgentsSource({ agents: [], notRunning: [] }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Агентов нет' })).toBeTruthy();
    cleanup();
    await mount(<AgentsView source={createFakeAgentsSource({ fail: (c) => (c === 'listAgents' ? new Error('x') : null) })} />, OWNER);
    expect(await screen.findByText('Не удалось загрузить список')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Повторить' })).toBeTruthy();
    cleanup();
    await page(createFakeAgentsSource({ agents: createFakeAgentsSource().agents.slice(0, 1) }), { role: 'owner', locale: 'en' });
    expect(await screen.findByText('1 agent')).toBeTruthy();
  });
});
