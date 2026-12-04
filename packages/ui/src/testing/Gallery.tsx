// Test support (not part of the kit): every component with data from the mockups, for computed-style checks and screenshots.
// Items marked data-probe are looked up by name in the browser tests.
import type { ReactNode } from 'react';
import { Bell } from '@phosphor-icons/react/dist/ssr/Bell';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { Gauge } from '@phosphor-icons/react/dist/ssr/Gauge';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Tray } from '@phosphor-icons/react/dist/ssr/Tray';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { Avatar } from '../avatar';
import { Banner } from '../banner';
import { Button, IconButton } from '../button';
import { Card, CardText } from '../card';
import { Checkbox } from '../checkbox';
import { CodeBlock } from '../code-block';
import { CodeInput } from '../code-input';
import { EmptyState } from '../empty-state';
import { Field } from '../field';
import { Input } from '../input';
import { KpiCard } from '../kpi-card';
import { PasswordMeter } from '../password-meter';
import { Progress } from '../progress';
import { Radio, RadioGroup } from '../radio';
import { Segmented } from '../segmented';
import { Select } from '../select';
import { BottomActions, IconRail, IconRailItem, Sidebar, SidebarItem, TopBar } from '../shell';
import { Sparkline } from '../sparkline';
import { StatusDot } from '../status-dot';
import { Table, Td, Th } from '../table';
import { Tabs } from '../tabs';
import { Tag } from '../tag';
import { Textarea } from '../textarea';
import { Timeline, TimelineRow } from '../timeline-row';
import { Toggle } from '../toggle';
import { Tooltip } from '../tooltip';
import { UptimeBars, type UptimeDay } from '../uptime-bars';

const noop = (): void => undefined;

export function bars(n: number, downs: number[] = [], degs: number[] = []): UptimeDay[] {
  return Array.from({ length: n }, (_, i): UptimeDay => ({ state: downs.includes(i) ? 'down' : degs.includes(i) ? 'degraded' : 'up' }));
}

function Probe({ name, children }: { name: string; children: ReactNode }) {
  return <div data-probe={name} style={{ display: 'contents' }}>{children}</div>;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <h6 className="dz-text-muted">{title}</h6>
      {children}
    </section>
  );
}

interface Service {
  name: string;
  where: string;
  status: 'problem' | 'degraded' | 'healthy';
  days: UptimeDay[];
  p95: string;
  up: string;
}

const SERVICES: Service[] = [
  { name: 'payments-api', where: 'k8s · prod · 3 региона', status: 'problem', days: bars(45, [44], [30]), p95: '—', up: '99,71%' },
  { name: 'checkout-web', where: 'Vercel', status: 'degraded', days: bars(45, [], [44]), p95: '640 мс', up: '99,93%' },
  { name: 'orders-service', where: 'k8s · prod', status: 'healthy', days: bars(45), p95: '88 мс', up: '100%' },
];

const row = { display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' } as const;

export function Gallery() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 28, padding: 28, width: 1100 }}>
      <Section title="Buttons and tags">
        <div style={row}>
          <Probe name="btn-primary"><Button variant="primary">Проверка</Button></Probe>
          <Probe name="btn-secondary"><Button variant="secondary">Эскалировать</Button></Probe>
          <Probe name="btn-ghost"><Button variant="ghost">Отмена</Button></Probe>
          <Button variant="primary" icon={<Plus size={16} aria-hidden="true" />}>Добавить</Button>
          <Probe name="btn-loading"><Button variant="primary" loading>Сохранение</Button></Probe>
          <Button variant="primary" disabled>Недоступно</Button>
          <Probe name="btn-icon"><IconButton label="Уведомления" icon={<Bell size={18} aria-hidden="true" />} /></Probe>
          <Probe name="tag-accent"><Tag variant="accent">Подтверждён</Tag></Probe>
          <Probe name="tag-neutral"><Tag variant="neutral">HTTP</Tag></Probe>
          <Probe name="tag-outline"><Tag variant="outline">Критично</Tag></Probe>
          <Probe name="link"><a href="/docs">Документация</a></Probe>
          <Tag variant="accent-2">beta</Tag>
          <Avatar name="Аня Ковалёва" />
          <Avatar name="Игорь Савин" tone="neutral" />
        </div>
      </Section>

      <Section title="KPI, cards, banner">
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 12 }}>
          <Probe name="kpi"><KpiCard label="В норме" value="28 / 30" sub="142 проверки" /></Probe>
          <Probe name="kpi-problem"><KpiCard label="Открытые инциденты" value="1" sub="MTTA 1 мин 40 с" tone="problem" /></Probe>
          <KpiCard label="SSL истекает" value="2" sub="в ближайшие 14 дней" />
          <KpiCard label="Аптайм 30 дней" value="99,94%" sub="SLO 99,9%" />
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Probe name="card">
            <Card kicker="Дежурство" title="Backend" meta="Аня К. · до пятницы">
              <CardText>Сменяется по пятницам в 10:00, эскалация через 5 минут.</CardText>
              <Button variant="secondary">Поменяться</Button>
            </Card>
          </Probe>
          <Card kicker="Агент" title="acme-dc-1" problem meta="не отвечает 14 мин"><CardText>Проверки внутренних ресурсов остановлены.</CardText></Card>
        </div>
        <Probe name="banner-problem">
          <Banner
            tone="problem"
            icon={<StatusDot status="problem" pulse label="Сбой" />}
            title="payments-api: /health отвечает 503"
            action={<Button variant="secondary">Открыть инцидент</Button>}
          >
            INC-142 · 14 мин · причина, вероятно, в postgres-main (connection refused)
          </Banner>
        </Probe>
        <Probe name="banner"><Banner icon={<Warning size={18} />} title="Агент dev-box не на связи 14 мин" action={<Button variant="ghost">Инструкция</Button>}>В проверке на нём помечены, алерты по ним не отправляются.</Banner></Probe>
      </Section>

      <Section title="Services table">
        <Probe name="table">
          <Table caption="Сервисы">
            <thead><tr><Th>Сервис</Th><Th>Проверки</Th><Th>90 дней</Th><Th numeric>p95</Th><Th numeric>Аптайм</Th></tr></thead>
            <tbody>
              {SERVICES.map((svc) => (
                <tr key={svc.name}>
                  <Td>
                    <span style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <StatusDot status={svc.status} label={svc.status} />
                      <span>{svc.name}<br /><span className="dz-text-muted" style={{ fontSize: 11 }}>{svc.where}</span></span>
                    </span>
                  </Td>
                  <Td><Tag>HTTP</Tag> <Tag>SSL</Tag></Td>
                  <Td><div style={{ width: 360 }} data-probe={svc.name === 'payments-api' ? 'bars' : undefined}><UptimeBars days={svc.days} label="45 дней" size="lg" /></div></Td>
                  <Td numeric>{svc.p95}</Td>
                  <Td numeric>{svc.up}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Probe>
      </Section>

      <Section title="Forms">
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 16 }}>
          <Probe name="field"><Field label="Адрес" hint="Без слеша на конце">{(c) => <Input {...c} defaultValue="https://payments.padelapp.club" />}</Field></Probe>
          <Field label="Пароль" error="Не короче 12 символов">{(c) => <Input {...c} type="password" defaultValue="short" />}</Field>
          <Field label="Окружение">{(c) => <Select {...c} defaultValue="prod"><option value="prod">production</option><option value="stage">staging</option></Select>}</Field>
          <div style={{ gridColumn: 'span 3' }}><Field label="Сообщение">{(c) => <Textarea {...c} defaultValue="Возможны кратковременные ошибки push-уведомлений." />}</Field></div>
        </div>
        <div style={row}>
          <Probe name="segmented"><Segmented label="Период" options={[{ value: 'd', label: 'День' }, { value: 'w', label: 'Неделя' }, { value: 'm', label: 'Месяц' }]} value="w" onChange={noop} /></Probe>
          <Probe name="checkbox"><Checkbox label="Копировать правила" defaultChecked /></Probe>
          <Checkbox label="Копировать секреты" />
          <Probe name="radio"><Radio name="r" label="Production" defaultChecked /></Probe>
          <Radio name="r" label="Staging" />
          <Probe name="toggle-on"><Toggle checked label="Ежедневный дайджест" onChange={noop} /></Probe>
          <Probe name="toggle-off"><Toggle checked={false} label="Тихие часы" onChange={noop} /></Probe>
          <RadioGroup label="Канал" value="tg" onChange={noop} orientation="horizontal" options={[{ value: 'tg', label: 'Telegram' }, { value: 'em', label: 'Email' }]} />
        </div>
        <div style={row}>
          <Probe name="code-input"><CodeInput value="4829" onChange={noop} label="Код" getDigitLabel={(i, n) => `${i + 1} / ${n}`} /></Probe>
          <CodeInput value="118204" invalid size="md" onChange={noop} label="Код" getDigitLabel={(i, n) => `${i + 1} / ${n}`} />
          <div style={{ width: 280 }}><Probe name="meter"><PasswordMeter score={3} label="Надёжность" valueText="Хороший" /></Probe></div>
          <div style={{ width: 200 }}><Probe name="progress"><Progress value={62} label="Бюджет ошибок" /></Probe></div>
        </div>
      </Section>

      <Section title="Navigation">
        <Probe name="tabs"><Tabs label="Сервис" value="e" onChange={noop} items={[{ id: 'e', label: 'Эндпоинты', panel: <p>Список эндпоинтов</p> }, { id: 'd', label: 'Зависимости', panel: null }, { id: 's', label: 'SSL', panel: null }]} /></Probe>
        <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
          <Probe name="sidebar">
            <Sidebar label="Меню">
              <SidebarItem icon={<Gauge size={17} aria-hidden="true" />} label="Обзор" active href="/" />
              <SidebarItem icon={<Cube size={17} aria-hidden="true" />} label="Сервисы" href="/s" />
              <SidebarItem icon={<Bell size={17} aria-hidden="true" />} label="Инциденты" badge="1" href="/i" />
            </Sidebar>
          </Probe>
          <Probe name="rail">
            <IconRail label="Меню">
              <IconRailItem icon={<Gauge size={20} />} label="Обзор" active />
              <IconRailItem icon={<Bell size={20} />} label="Инциденты" badgeLabel="1 открыт" />
            </IconRail>
          </Probe>
          <div style={{ flex: 1 }}>
            <TopBar title="Инциденты" leading={<IconButton label="Меню" variant="ghost" icon={<Plus size={18} />} />} />
            <BottomActions label="Действия"><Button size="lg">Статус</Button><Button size="lg" variant="primary">Решено</Button></BottomActions>
          </div>
        </div>
      </Section>

      <Section title="Incident">
        <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr', gap: 24 }}>
          <Probe name="timeline">
            <Timeline aria-label="Хронология">
              <TimelineRow time="03:11:20" title="postgres-main: connection refused" detail="агент acme-dc-1 · подтверждено 3/3 попытками" tone="key" />
              <TimelineRow time="03:12:02" title="Создан инцидент INC-142" detail="Критично · политика «Backend»" />
              <TimelineRow time="03:13:44" title="Аня К. подтвердила с телефона" detail="MTTA 1 мин 41 с" tone="done" />
              <TimelineRow time="03:14:30" title="Обновлена статус-страница" />
            </Timeline>
          </Probe>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Probe name="code-block"><CodeBlock code={'pg: connect ECONNREFUSED 10.0.4.12:5432\ntimeout 5000 ms'} label="Последняя ошибка" copyLabel="Копировать" copiedLabel="Скопировано" /></Probe>
            <Probe name="sparkline-bars"><Sparkline variant="bars" hot={7} values={[3, 4, 3, 5, 4, 4, 3, 6, 5, 4, 9, 9, 10, 10, 9, 10, 10]} label="Ответ /health" width={220} height={36} /></Probe>
            <Sparkline values={[4, 5, 4, 6, 5, 8, 12, 9, 7]} label="p95" width={220} height={36} />
          </div>
        </div>
      </Section>

      <Section title="Empty, tooltip, toast">
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
          <Probe name="empty"><EmptyState icon={<Tray size={20} />} title="Сервисов пока нет" description="Добавьте первый сервис или healthcheck-эндпоинт." action={<Button variant="ghost">Добавить сервис</Button>} /></Probe>
          <div style={{ paddingTop: 40 }}>
            <Tooltip content="Скопировать команду"><Button>Копировать</Button></Tooltip>
          </div>
        </div>
        <div style={{ position: 'relative', height: 56 }}>
          <div className="dz-toast-region" style={{ position: 'absolute' }}>
            <div className="dz-toast" data-probe="toast"><span className="dz-toast-icon"><Plus size={16} /></span>Команда скопирована</div>
          </div>
        </div>
      </Section>
    </div>
  );
}
