import { defineMessages } from '../../i18n/messages';

/**
 * T-559 (DZ-43): the incident card of the panel and the one-time offer of browser notifications. Texts of the handoff
 * (design_handoffs/dozor-next/TEXTS.md, "Карточка в панели (WB1)"); `returns`, `cause` and the fallback `since` are lines of the
 * Telegram table of the same file, which the WB1 mockup shows in the card too. Namespace
 * `incidentCard`, in the lazy chunk of shell/live.tsx with the card itself.
 */
export const cardMessages = defineMessages('incidentCard', {
  ru: {
    region: 'Новые сбои',
    down: '{service} не отвечает',
    groupDown: {
      one: 'Вместе с ней не работает {count} сервис',
      few: 'Вместе с ней не работают {count} сервиса',
      many: 'Вместе с ней не работают {count} сервисов',
      other: 'Вместе с ней не работают {count} сервиса',
    },
    returns: 'Приходит {code} вместо {expected}',
    cause: 'Похоже, из-за {service}',
    since: 'С {time}, {env}',
    sinceNoEnv: 'С {time}',
    take: 'Беру',
    open: 'Открыть',
    mine: 'Инцидент ваш',
    mineText: 'Команда видит, что вы занялись',
    takenBy: 'Разбирается {name}',
    someone: 'участник команды',
    many: 'Упало сразу {count}',
    openList: 'Открыть список',
    up: '{service} снова работает',
    upFor: { one: 'Не отвечал {count} минуту', few: 'Не отвечал {count} минуты', many: 'Не отвечал {count} минут', other: 'Не отвечал {count} минуты' },
    takeFailed: 'Не получилось взять инцидент. Попробуйте ещё раз или откройте его',
    close: 'Закрыть',
    askText: 'Сегодня ваша смена. Показывать сбои, даже когда открыта другая вкладка?',
    askOn: 'Включить',
    askNo: 'Не нужно',
  },
  en: {
    region: 'New outages',
    down: '{service} is down',
    groupDown: { one: '{count} service is down with it', other: '{count} services are down with it' },
    returns: 'Returns {code} instead of {expected}',
    cause: 'Likely because of {service}',
    since: 'Since {time}, {env}',
    sinceNoEnv: 'Since {time}',
    take: 'Take it',
    open: 'Open',
    mine: 'The incident is yours',
    mineText: 'The team sees that you are on it',
    takenBy: '{name} is on it',
    someone: 'A teammate',
    many: '{count} went down at once',
    openList: 'Open the list',
    up: '{service} is working again',
    upFor: { one: 'It was down for {count} minute', other: 'It was down for {count} minutes' },
    takeFailed: 'Could not take the incident. Try again or open it',
    close: 'Close',
    askText: 'You are on call today. Show outages even when another tab is open?',
    askOn: 'Turn on',
    askNo: 'No, thanks',
  },
});
