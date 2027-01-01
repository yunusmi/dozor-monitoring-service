# Тексты, русский и английский

Брать дословно. `{…}` это подстановка, числа через правила языка. Тексты писем целиком лежат в `mails/`. Слова, которых здесь нет, взять из макета, английский написать в том же тоне: просто и коротко.

Имена, числа и сроки в примерах (payments-api, 30 секунд, 42 секунды) заменить настоящими данными.

## Новая проверка (NC1)

| Русский | English |
|---|---|
| Какой адрес открывать | Which address to open |
| Лучше всего адрес, который отвечает, только когда сервис правда работает: /health, /api/status | Best is an address that answers only when the service really works: /health, /api/status |
| Когда считать, что всё хорошо | When is everything fine |
| Любой успешный ответ, 2xx | Any successful answer, 2xx |
| Свой код | A specific code |
| Проверять поле в ответе | Check a field of the answer |
| Ограничить время ответа | Limit the response time |
| Как часто | How often |
| Откуда проверять | Where to check from |
| Из интернета, сервер Dozor во Франкфурте | From the internet, the Dozor server in Frankfurt |
| Так ваш сервис видят посетители | This is how visitors see your service |
| Из вашей сети, через агента | From your network, through an agent |
| Для того, что снаружи не видно: базы, очереди, внутренние адреса | For what is not visible from outside: databases, queues, internal addresses |
| Установить агента | Install an agent |
| Если сломается | If it breaks |
| Критично: алерт дежурному сразу | Critical: alert the person on call at once |
| Предупреждение: не срочно | Warning: not urgent |
| Дополнительно | More options |
| заголовки, сколько ждать ответа, окружения | headers, how long to wait, environments |

## Отказы (NC2)

| Русский | English |
|---|---|
| Домен ещё не подтверждён | The domain is not confirmed yet |
| Чаще раза в 5 минут можно только свой домен | More often than every 5 minutes is only for your own domain |
| Проверять раз в 5 минут | Check every 5 minutes |
| Подтвердить домен | Confirm the domain |
| Слишком много проверок чужих доменов | Too many checks of unconfirmed domains |
| Без подтверждения можно не больше {n}. Подтвердите домен или удалите лишние | Without confirmation you can have up to {n}. Confirm the domain or delete some |
| Все проверки | All checks |
| Этот адрес видно только из вашей сети | This address is visible only from your network |
| Из интернета Dozor до него не достанет, нужен агент | Dozor cannot reach it from the internet, you need an agent |
| Проверять через агента | Check through an agent |
| Изменить адрес | Change the address |
| У вас нет права создавать проверки | You cannot create checks |
| Попросите инженера или администратора компании | Ask an engineer or an admin of the company |
| Кто может помочь | Who can help |
| Не знаем, сохранилась ли проверка | We do not know if the check was saved |
| Связь оборвалась. Повторить безопасно, второй такой же не появится | The connection was lost. It is safe to try again, a second copy will not appear |
| Повторить | Try again |

## Домены (NC4)

| Русский | English |
|---|---|
| Домены | Domains |
| Подтверждённые домены можно проверять каждые 30 секунд | Confirmed domains can be checked every 30 seconds |
| Добавить домен | Add a domain |
| подтверждён, вместе со всеми поддоменами | confirmed, with all its subdomains |
| запись пока не нашли. В DNS она появляется не сразу, иногда через час | the record is not found yet. DNS takes time, sometimes an hour |
| Проверить ещё раз | Check again |
| запись пропала, проверки чаще раза в 5 минут остановлены | the record is gone, checks more often than every 5 minutes are stopped |
| Вернуть запись | Restore the record |
| Убрать | Remove |

## Сервисы (SV1–SV4)

| Русский | English |
|---|---|
| Сервисы | Services |
| Добавить сервис | Add a service |
| Все | All |
| Сломано | Down |
| Внимание | Attention |
| Работают | Working |
| Ждём ответ | Waiting |
| Не отвечает {duration} | Down for {duration} |
| {name} чинит | {name} is on it |
| похоже, причина сбоя здесь | likely the cause is here |
| Отвечает медленно | Slow |
| {ms} мс, обычно {usual} | {ms} ms, usually {usual} |
| Сертификат на {n} дней | Certificate: {n} days left |
| пора обновить | time to renew |
| Ждём первый ответ | Waiting for the first answer |
| Ничего не нашлось | Nothing found |
| Показать все | Show all |
| Обзор | Overview |
| Проверки | Checks |
| Скорость | Speed |
| Связи | Dependencies |
| История | History |
| Настройки | Settings |
| Всё работает | Everything works |
| Похоже, из-за {service} | Likely because of {service} |
| Разбирается {name}, с {time} | {name} is on it since {time} |
| за {n} минут до сбоя | {n} minutes before the outage |
| Указать зависимость | Add a dependency |
| Да, зависит | Yes, it depends |
| За чем следить? | What should we watch? |
| Сервис это всё, что может сломаться: сайт, API, база, сервер, ночная задача. Вставьте адрес, остальное Dozor определит сам | A service is anything that can break: a site, an API, a database, a server, a nightly job. Paste an address, Dozor will figure out the rest |
| Вставить списком | Paste a list |
| Перенести из Grafana или Uptime Kuma | Move from Grafana or Uptime Kuma |
| Это база, сервер или задача | It is a database, a server or a job |
| Отвечает за {ms} мс. Вот за чем можно следить | Answers in {ms} ms. Here is what we can watch |
| Взяли из адреса, можно поменять | Taken from the address, you can change it |

## Подсказки (SV6)

| Русский | English |
|---|---|
| **Доступность.** Сколько времени сервис отвечал за 30 дней. 99,9% это около 43 минут простоя за месяц | **Uptime.** How much of the last 30 days the service was answering. 99.9% is about 43 minutes down in a month |
| **Отклик.** За сколько сервис отвечает на наши проверки. 95 ответов из 100 быстрее этого числа | **Response time.** How fast the service answers our checks. 95 answers out of 100 are faster than this |
| **Полоски.** Каждая полоска это один день. Серая: всё работало. Жёлтая: были перебои. Красная: долго не отвечал | **Bars.** Each bar is one day. Grey: all good. Yellow: there were interruptions. Red: it was down for long |
| **Зачем связи.** Когда падает база, падают и все, кто от неё зависит. Если связи указаны, дежурный получит один алерт о базе, а не пять обо всём сразу | **Why link services.** When a database goes down, everything that depends on it goes down too. With links set, the person on call gets one alert about the database instead of five about everything |
| **Почему похоже на причину.** payments-api зависит от postgres-main, а тот перестал отвечать на 42 секунды раньше | **Why this looks like the cause.** payments-api depends on postgres-main, and postgres-main stopped answering 42 seconds earlier |
| **Проверка.** Dozor сам открывает адрес раз в 30 секунд и сверяет ответ с тем, что вы ждёте | **Check.** Dozor opens the address every 30 seconds and compares the answer with what you expect |
| **Почему не сразу.** Один неудачный ответ ещё не сбой. Dozor переспрашивает, и только потом шлёт алерт | **Why not at once.** One failed answer is not an outage yet. Dozor asks again and only then sends an alert |
| **Откуда цифры.** Это ответы на наши проверки, а не запросы ваших посетителей | **Where the numbers come from.** These are answers to our checks, not requests of your visitors |
| **Версии.** Отметка, что вышло обновление сервиса. Ставится из CI одной командой или вручную. Помогает понять, после чего сломалось | **Versions.** A mark that an update of the service came out. Set from CI with one command or by hand. Helps to see what broke it |
| **Окружение.** Рабочая версия и тестовая живут по разным адресам. Переключить можно вверху меню | **Environment.** The live version and the test one have different addresses. Switch at the top of the menu |
| **Команда.** Просто подпись, чтобы было понятно, к кому идти. Кому приходит алерт, решает дежурство | **Team.** Just a label to know whom to ask. Who gets the alert is decided by the on-call schedule |

## Агенты (AG1–AG3)

| Русский | English |
|---|---|
| Агенты | Agents |
| Глаза Dozor внутри вашей сети | The eyes of Dozor inside your network |
| Подключить агента | Connect an agent |
| агент сам выходит наружу | the agent connects out by itself |
| порты открывать не нужно | no ports to open |
| На связи | Online |
| отозвался {time} назад | last seen {time} ago |
| Пропал {duration} назад | Gone for {duration} |
| {n} проверки ждут его | {n} checks are waiting for it |
| Где он будет стоять | Where it will run |
| Так он будет называться в алертах | This name appears in alerts |
| Куда ему можно ходить | Where it may go |
| Обычно это адреса вашей внутренней сети | Usually the addresses of your internal network |
| Поискать базы и очереди в этой сети, чтобы не вводить руками | Look for databases and queues in this network so you do not type them in |
| Запустите на сервере одну команду | Run one command on the server |
| Скачает готового агента и запустит. Нужен только Docker, вход в GitHub не нужен | Downloads the agent and starts it. Needs only Docker, no GitHub login |
| Возьмёт открытый код с GitHub и соберёт агента прямо на вашем сервере. Нужен Docker и пара минут | Takes the open code from GitHub and builds the agent on your server. Needs Docker and a couple of minutes |
| Поставит агента обычной службой Linux. Docker не нужен, Node.js уже внутри | Installs the agent as a plain Linux service. No Docker needed, Node.js is included |
| Для кластера. Нужны kubectl и Helm | For a cluster. Needs kubectl and Helm |
| Собрать из кода | Build from source |
| Без Docker | Without Docker |
| Команда спросит ключ. Вот он, показываем один раз | The command asks for the key. Here it is, shown once |
| Посмотреть, что делает команда | See what the command does |
| Запустил | I ran it |
| Ждём, когда он отзовётся | Waiting for it to answer |
| Слушаем… обычно меньше минуты | Listening… usually under a minute |
| Долго тихо? Чаще всего сервер не пускает наружу. Ему нужен выход на {host}, порт 443 | Quiet for long? Most often the server blocks outgoing traffic. It needs access to {host}, port 443 |
| {name} на связи | {name} is online |
| Нашёл в сети {list}. Добавить их в Dozor? | Found {list} in the network. Add them to Dozor? |
| Осталось сказать, что он будет проверять: базу, очередь или внутренний адрес | Now tell it what to check: a database, a queue or an internal address |
| Новый ключ | New key |
| Маленькая программа на вашем сервере. Проверяет то, что из интернета не видно, и сообщает в Dozor | A small program on your server. It checks what is not visible from the internet and reports to Dozor |
| Куда агенту можно ходить. За пределы этого списка он не пойдёт, даже если его попросят | Where the agent may go. It never goes outside this list, even if asked |
| По нему Dozor узнаёт агента. Показываем один раз. Потеряли: создайте новый, старый перестанет работать | Dozor knows the agent by it. Shown once. Lost it: create a new one, the old one stops working |
| Агент отзывается каждые несколько секунд. Если пропал, придёт один алерт об агенте, а не обо всём, что за ним | The agent answers every few seconds. If it is gone, you get one alert about the agent, not about everything behind it |

## Откуда видно сбой (PT1)

| Русский | English |
|---|---|
| Откуда видно {service} | Where {service} is seen from |
| Из {place} работает, из {place2} нет | Works from {place}, not from {place2} |
| Сам сервис жив. Похоже, дело в дороге: провайдер, CDN или блокировка по стране | The service itself is alive. Likely it is the route: a provider, a CDN or a country block |
| Внутри работает, снаружи не пускает | Works inside, blocked from outside |
| Сервис жив. Проверьте домен, сертификат, nginx или защиту от атак | The service is alive. Check the domain, the certificate, nginx or attack protection |
| Снаружи работает, агент не видит | Works from outside, the agent does not see it |
| Похоже, дело во внутренней сети или в самом агенте | Likely it is the internal network or the agent |
| Не отвечает отовсюду | Down from everywhere |
| Дело в самом сервисе. Смотрите его логи и то, от чего он зависит | It is the service itself. Look at its logs and at what it depends on |
| Не отвечает, но смотрим только из одного места | Down, but we look from one place only |
| Сервис сломан или дорога до него, пока не понять. Поставьте агента рядом с сервисом, и станет видно | The service or the route to it, we cannot tell yet. Put an agent next to the service to see it |
| Ошибки через раз | Errors now and then |
| Изнутри, {agent} | From inside, {agent} |

## Репетиция и инцидент (RC1, RC2)

| Русский | English |
|---|---|
| Что будет, если упадёт | What happens if this goes down |
| Ничего не ломаем и никому не пишем. Считаем по связям и дежурству, которые у вас указаны | Nothing breaks and nobody gets a message. We calculate from your dependencies and on-call schedule |
| {n} алертов | {n} alerts |
| Dozor не знает, что они ходят в эту базу. Свяжите, и алерт будет один | Dozor does not know that they use this database. Link them and there will be one alert |
| Связать их с базой | Link them to the database |
| внутри | inside |
| свой алерт | its own alert |
| Похоже, причина здесь | Likely the cause is here |
| Внутри этого же инцидента, {n} | Inside the same incident, {n} |
| Как это было | What happened |
| Без связей пришло бы {n} алертов | Without links you would have got {n} alerts |
| Не могу, передать | I cannot, pass it on |

## Telegram (TG1)

| Русский | English |
|---|---|
| 🔴 {service} не отвечает | 🔴 {service} is down |
| 🔴 {service} не отвечает {n} минут | 🔴 {service} is down for {n} minutes |
| Приходит {code} вместо {expected} | Returns {code} instead of {expected} |
| Похоже, из-за {service} | Likely because of {service} |
| С {time}, {env} | Since {time}, {env} |
| Дежурит {name} | On call: {name} |
| 👤 Разбирается {name}, с {time} | 👤 {name} is on it since {time} |
| {name} пока без ответа, теперь очередь ваша | No answer from {name} yet, you are next |
| Вместе с ней не работают {n} сервисов: {list} и ещё {more} | {n} services are down with it: {list} and {more} more |
| ✅ {service} снова работает | ✅ {service} is working again |
| ✅ {service} не отвечал {n} минут | ✅ {service} was down for {n} minutes |
| Кто чинил: {name} | Fixed by {name} |
| Беру | Take it |
| Открыть | Open |
| Инцидент ваш | The incident is yours |
| Сейчас всё работает | Everything is working now |
| Завтра в {time} начнётся ваша смена | Your shift starts tomorrow at {time} |

## Карточка в панели (WB1)

| Русский | English |
|---|---|
| {service} не отвечает | {service} is down |
| Вместе с ней не работают {n} сервисов | {n} services are down with it |
| Инцидент ваш | The incident is yours |
| Команда видит, что вы занялись | The team sees that you are on it |
| Разбирается {name} | {name} is on it |
| Упало сразу {n} | {n} went down at once |
| Открыть список | Open the list |
| {service} снова работает | {service} is working again |
| Не отвечал {n} минут | It was down for {n} minutes |
| Сегодня ваша смена. Показывать сбои, даже когда открыта другая вкладка? | You are on call today. Show outages even when another tab is open? |
| Включить | Turn on |
| Не нужно | No, thanks |

