import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BRAND_FOOTER_PATH, BRAND_HEADER_PATH, type MailContent, mailHref, mailText, renderMail, textParts } from './index.ts';

const ORIGIN = 'https://app.dozor.run';
const HOSTILE = '<img src=x onerror=alert(1)>&"\'';
const HOSTILE_ESCAPED = '&lt;img src=x onerror=alert(1)&gt;&amp;&quot;&#39;';

/** The ready HTML of design_handoffs/dozor-next/mails (T-557): the layout must give the same document for the same data. */
function mockup(lang: 'ru' | 'en', name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../../../design_handoffs/dozor-next/mails/${lang}/${name}.html`, import.meta.url)), 'utf8').replace(/\r\n/g, '\n').trimEnd();
}

const DOWN: Record<'ru' | 'en', MailContent> = {
  ru: {
    lang: 'ru',
    subject: 'Не отвечает: payments-api, production',
    preheader: 'Приходит 503 вместо 200, с 14:12. Дежурит Аня',
    badge: { text: 'Сбой', tone: 'danger' },
    heading: 'payments-api не отвечает',
    lead: ['Приходит 503 вместо 200. Похоже, из-за базы postgres-main'],
    facts: [
      { label: 'Началось', value: 'сегодня в 14:12' },
      { label: 'Окружение', value: 'production' },
      { label: 'Дежурит', value: 'Аня Ковалёва' },
    ],
    button: { label: 'Открыть инцидент', href: 'https://app.dozor.run/incidents/143' },
    note: 'Взять инцидент можно на этой странице, в приложении или в Telegram',
    footer: ['Вы получили письмо, потому что сейчас ваша смена'],
    footerLinks: [{ label: 'Настроить письма', href: 'https://app.dozor.run/profile/notifications' }],
  },
  en: {
    lang: 'en',
    subject: 'Down: payments-api, production',
    preheader: 'Returns 503 instead of 200 since 14:12. Anya is on call',
    badge: { text: 'Outage', tone: 'danger' },
    heading: 'payments-api is down',
    lead: ['It returns 503 instead of 200. Likely because of the postgres-main database'],
    facts: [
      { label: 'Started', value: 'today at 14:12' },
      { label: 'Environment', value: 'production' },
      { label: 'On call', value: 'Anya Kovaleva' },
    ],
    button: { label: 'Open the incident', href: 'https://app.dozor.run/incidents/143' },
    note: 'You can take the incident on that page, in the app or in Telegram',
    footer: ['You got this because you are on call now'],
    footerLinks: [{ label: 'Email settings', href: 'https://app.dozor.run/profile/notifications' }],
  },
};

describe('renderMail: the layout of mails/', () => {
  it.each(['ru', 'en'] as const)('the incident mail (down, %s) is the document of mails/', (lang) => {
    expect(renderMail(DOWN[lang], { origin: ORIGIN })).toBe(mockup(lang, 'down'));
  });

  it('the code mail (a code, no label, no button) is the document of mails/ru/code', () => {
    const content: MailContent = {
      lang: 'ru',
      subject: '482 913 это ваш код для Dozor',
      preheader: 'Работает 15 минут. Никому его не говорите',
      heading: 'Ваш код',
      lead: ['Введите его на странице, где вы регистрируетесь'],
      code: '482 913',
      footer: ['Код работает 15 минут. Не регистрировались? Просто удалите письмо'],
    };
    expect(renderMail(content, { origin: ORIGIN })).toBe(mockup('ru', 'code'));
  });

  it('the status mail writes as the company, with unsubscribe and "Работает на Dozor" (mails/ru/status)', () => {
    const content: MailContent = {
      lang: 'ru',
      subject: 'Company: оплата может не проходить',
      preheader: 'Выясняем причину, с 14:15. Следующее письмо пришлём, когда починим',
      sender: 'Company',
      badge: { text: 'Выясняем причину', tone: 'warning' },
      heading: 'Оплата может не проходить',
      lead: ['Мы видим проблему и выясняем причину. Деньги повторно не спишутся'],
      facts: [
        { label: 'Началось', value: 'сегодня в 14:12' },
        { label: 'Затронуто', value: 'Оплата картой' },
      ],
      button: { label: 'Открыть статус', href: 'https://status.dozor.run/company' },
      footer: ['Вы подписались на новости о работе Company'],
      footerLinks: [{ label: 'Отписаться', href: 'https://app.dozor.run/profile/notifications' }],
      poweredBy: 'Работает на Dozor',
    };
    expect(renderMail(content, { origin: ORIGIN })).toBe(mockup('ru', 'status'));
  });

  it('has no header image any more: one image, the 22 px mark on PUBLIC_URL', () => {
    const html = renderMail(DOWN.ru, { origin: ORIGIN }) ?? '';
    expect(html).not.toContain(BRAND_HEADER_PATH);
    expect(html.match(/<img /g)).toHaveLength(1);
    expect(html).toContain(`<img src="${ORIGIN}${BRAND_FOOTER_PATH}" width="22" height="22" alt=""`);
  });

  it('escapes every value; only bodyHtml goes in as it is', () => {
    const content: MailContent = {
      subject: HOSTILE,
      preheader: HOSTILE,
      sender: null,
      badge: { text: HOSTILE, tone: 'warning' },
      heading: HOSTILE,
      lead: [HOSTILE],
      code: HOSTILE,
      facts: [{ label: HOSTILE, value: HOSTILE }],
      button: { label: HOSTILE, href: 'https://x.test/a?b=1&c="><script>' },
      note: HOSTILE,
      footer: [HOSTILE],
      footerLinks: [{ label: HOSTILE, href: 'https://x.test/' }],
      poweredBy: HOSTILE,
      bodyHtml: '<p>tenant</p>',
    };
    const html = renderMail(content, { origin: ORIGIN }) ?? '';
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>');
    // title, preheader, badge, heading, lead, code, fact label and value, button, note, footer line, footer link, powered by
    expect(html.split(HOSTILE_ESCAPED).length - 1).toBe(13);
    expect(html).toContain('href="https://x.test/a?b=1&amp;c=%22%3E%3Cscript%3E"');
    expect(html).toContain('\n<p>tenant</p>\n');
    // a company name as the sender is escaped too
    expect(renderMail({ subject: 's', sender: HOSTILE }, { origin: ORIGIN })).toContain(`>${HOSTILE_ESCAPED}</span>`);
  });

  it('a value never breaks a line of the text part or of a header-like line of the HTML', () => {
    const text = mailText({ subject: 's', heading: 'a\r\nb', facts: [{ label: 'x', value: 'one\ntwo\u2028three' }] });
    expect(text).toBe('a b\n\nx: one two three');
  });

  it('a link that is not absolute https (http only on a loopback host) leaves the button out; so does no PUBLIC_URL', () => {
    for (const href of [null, undefined, '', '/incidents/1', 'javascript:alert(1)', 'http://app.dozor.run/x', 'https://u:p@app.dozor.run/', 'data:text/html,x', 'ftp://x']) {
      const content: MailContent = { subject: 's', heading: 'h', button: { label: 'Открыть', href } };
      expect(renderMail(content, { origin: ORIGIN })).not.toContain('Открыть');
      expect(mailText(content)).toBe('h');
      expect(mailHref(href)).toBeNull();
    }
    expect(mailHref('http://localhost:5173/incidents/1')).toBe('http://localhost:5173/incidents/1');
    for (const origin of [null, undefined, '', 'http://app.dozor.run', 'https://app.dozor.run/']) expect(renderMail(DOWN.ru, { origin })).toBeNull();
  });

  it('larger than maxBytes: null', () => {
    const html = renderMail(DOWN.ru, { origin: ORIGIN }) ?? '';
    expect(renderMail(DOWN.ru, { origin: ORIGIN, maxBytes: Buffer.byteLength(html) })).toBe(html);
    expect(renderMail(DOWN.ru, { origin: ORIGIN, maxBytes: Buffer.byteLength(html) - 1 })).toBeNull();
  });
});

describe('textParts', () => {
  it('one block of `Label: value` lines is facts; anything else stays paragraphs with their line breaks', () => {
    expect(textParts('Расписание: Backend\nСмена: 2 января 10:00')).toEqual({
      lead: [],
      facts: [
        { label: 'Расписание', value: 'Backend' },
        { label: 'Смена', value: '2 января 10:00' },
      ],
    });
    expect(textParts('Сводка\nSSL: в норме\n\nАлерты: 3')).toEqual({ lead: ['Сводка\nSSL: в норме', 'Алерты: 3'], facts: [] });
    expect(textParts('Ссылка: https://x.test/a')).toEqual({ lead: ['Ссылка: https://x.test/a'], facts: [] });
    expect(textParts('Одно предложение без двоеточия.')).toEqual({ lead: ['Одно предложение без двоеточия.'], facts: [] });
    // a paragraph keeps its line breaks in the HTML (escaped, <br>) and in the text
    const content: MailContent = { subject: 's', lead: [`a ${HOSTILE}\r\nb`] };
    expect(renderMail(content, { origin: ORIGIN })).toContain(`>a ${HOSTILE_ESCAPED}<br>b</p>`);
    expect(mailText(content)).toBe(`a ${HOSTILE}\nb`);
  });
});

describe('mailText', () => {
  it('says what the HTML says, with the URL of the button and of the footer links', () => {
    expect(mailText(DOWN.ru)).toBe(
      [
        'Сбой\npayments-api не отвечает',
        'Приходит 503 вместо 200. Похоже, из-за базы postgres-main',
        'Началось: сегодня в 14:12\nОкружение: production\nДежурит: Аня Ковалёва',
        'Открыть инцидент: https://app.dozor.run/incidents/143',
        'Взять инцидент можно на этой странице, в приложении или в Telegram',
        '--\nВы получили письмо, потому что сейчас ваша смена\nНастроить письма: https://app.dozor.run/profile/notifications',
      ].join('\n\n'),
    );
  });
});
