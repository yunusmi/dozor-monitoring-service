# Лендинг: новые тексты

Задача DZ-27. Лендинг уже в `main` (T-510), но со старыми словами про «будит» и ночь. Сверено с `ba2e8fa`. Верстка и анимации не меняются, меняются слова и время. Правила — `TONE.md`, вид — оба лендинга в `designs/`.

## Тексты, `apps/site/src/i18n/ru.ts` и `en.ts`

Неразрывные пробелы сохранить там, где они стоят сейчас.

| Ключ | Русский | English |
|---|---|---|
| `meta.home.title` | Dozor: мониторинг и дежурства, где алерты приходят только по делу | Dozor: monitoring and on-call where alerts come only when it matters |
| `hero.title` | Алерт дежурному. И только когда правда сломалось | Alerts the person on call. Only when something is really broken |
| `phone.dnd` | Всё спокойно | All quiet |
| `phone.muted.kicker` | INC-147 · тихо до 14:22 | INC-147 · muted until 14:22 |
| `phone.ack.title` | Взяли за {mtta}. Остальных не отвлекли | Taken in {mtta}. Nobody else was interrupted |
| `phone.ack.dnd` | через секунду после подтверждения | a second after confirmation |
| `phone.done.sleep` | Всё снова работает | Everything is back up |
| `phone.done.text` | Статус-страница обновлена. Хронология сохранена, по ней соберётся разбор | The status page is updated. The timeline is saved and ready for the postmortem |
| `phone.hint.lock` | Обычный рабочий день, всё работает | An ordinary working day, everything is up |
| `phone.hint.resolved` | Так выглядит спокойная смена | This is what a calm shift looks like |
| `problem.title` | Упала одна база. В чат прилетело 12 алертов, всем сразу | One database went down. Twelve alerts hit the chat, for everyone at once |
| `problem.text` | Что сломалось первым, непонятно. Кто этим займётся, тоже. Через месяц канал с алертами просто отключают, и настоящий сбой первыми замечают клиенты | Nobody knows what broke first, or who’s handling it. After a month of this the team mutes the alerts channel, and customers are the first to notice a real outage |
| `problem.compare` | Сравнить тот же сбой без Dozor и с Dozor | Compare the same outage without Dozor and with Dozor |
| `feed.repeat` | 14:12:51, повтор | 14:12:51, repeat |
| `feed.downMeta` | 14:12, подтверждено повторной проверкой. Алерт только у Ани: её смена | 14:12, confirmed by a second check. Only Emily got the alert: it’s her shift |
| `feed.takenMeta` | 14:13, эскалация отменена | 14:13, escalation cancelled |
| `feed.statusMeta` | 14:14, подписчики получили письмо | 14:14, subscribers got an email |
| `night.title` | Тот же сбой, но с Dozor | The same outage, with Dozor |
| `night.3.title` | Алерт получает дежурный | The person on call gets the alert |
| `night.3.text` | Только тот, чья сейчас смена, и сразу с причиной. Не ответил вовремя, алерт уйдёт следующему | Only whoever’s shift it is, with the cause already on screen. No answer in time? It goes to the next person |
| `proof.1.text` | Кулдауны, повторные отправки, закрытие инцидентов после рестартов. Эти правила выросли из настоящих сбоев | Cooldowns, delivery retries, closing incidents after restarts. These rules came from real outages |
| `faq.3.a` | Uptime Kuma скажет, что сервис лежит. Grafana покажет график. Dozor отвечает за то, что дальше: убедиться, что сбой настоящий, найти первопричину, сообщить нужному человеку, передать следующему и предупредить клиентов | Uptime Kuma tells you a service is down. Grafana shows you a chart. Dozor handles what comes next: making sure the outage is real, finding the root cause, telling the right person, passing it on and letting customers know |
| `faq.4.a` | Не выключайте его. Dozor заберёт проверки из Grafana, Uptime Kuma и Prometheus, а дежурства из PagerDuty. Пару недель держите оба рядом. Оставите тот, который меньше отвлекает зря | Keep it on. Dozor imports checks from Grafana, Uptime Kuma and Prometheus, and on-call schedules from PagerDuty. Run both side by side for a couple of weeks. Then keep the one that bothers you for nothing less often |
| `five.note` | Это проверка. Всё дошло, настоящий тоже дойдёт | This is a test. It got through, and a real one will too |
| `author.role` | Senior Fullstack-разработчик, который сам доводит код до сервера и отвечает за него в продакшене | Senior Fullstack Engineer who takes code all the way to the server and owns it in production |

## Новые ключи

| Что | Русский | English |
|---|---|---|
| Игорь, вместо `night.asleep` | следующий | next in line |
| Марк, вместо `night.asleep` | не дежурит | off shift |
| Вопрос перед «Когда приложения будут в сторах?» | А если сбой ночью? | What if it breaks at night? |
| Ответ | Дежурный сам решает, что его может разбудить. Критичный алерт в приложении пробьёт режим «Не беспокоить», остальное можно убрать тихими часами. А ротация смен следит, чтобы ночью не дежурил всегда один и тот же человек | The person on call decides what may wake them. A critical alert in the app breaks through Do Not Disturb, and quiet hours can hold back the rest. Rotations make sure it isn’t always the same person on call at night |

Вопросов становится семь, поправить список номеров в `Landing.astro`.

## `apps/site/src/components/Landing.astro`

- Всё время 03:1x становится 14:1x: экран телефона, лента, хронология, шаги.
- На экране блокировки вместо луны значок «готово».

## Не трогать

- `phone.confirmed`: «503 подтверждён» / “503 confirmed”. Это решение владельца от 01.01.2027, макет и `TEXTS.md` теперь такие же.
- Слово «разбудить» в новом ответе про ночь: там оно к месту.
