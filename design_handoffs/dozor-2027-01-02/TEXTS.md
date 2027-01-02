# Тексты, русский и английский

Брать дословно. `{…}` это подстановка, числа через правила языка. Без точки в конце заголовка и подписи. Чего здесь нет, взять из макета и перевести в том же тоне.

Одно слово на одну вещь: алерт, инцидент, сбой, дежурный, «Беру», «Починил», тишина (сервис молчит всем), «Тише» (молчат повторы одному), цели (SLO), карта связей.

## Инцидент

| Русский | English |
|---|---|
| {service} не отвечает {duration} | {service} is down for {duration} |
| Вместо {expected} приходит {got} | It returns {got} instead of {expected} |
| Похоже, из-за {service}: он перестал отвечать на {duration} раньше | Likely because of {service}: it stopped responding {duration} earlier |
| Причину пока не нашли | No cause found yet |
| Беру | Take it |
| Передать {name} | Pass to {name} |
| Никто не возьмёт: через {time} алерт уйдёт {name} сам | If nobody takes it, {name} gets the alert in {time} |
| Инцидент ваш, остальных не беспокоим | The incident is yours, nobody else is disturbed |
| Починил | Fixed |
| Не могу, передать | I can’t, pass it on |
| Ответит сам: Dozor закроет инцидент без вас | If it recovers, Dozor closes the incident for you |
| Разбирается {name} | {name} is on it |
| Забрать себе | Take it over |
| {service} снова работает | {service} is working again |
| Не отвечал {duration}, с {from} до {to} | It was down for {duration}, from {from} to {to} |
| Записать, что это было | Write down what it was |
| Что делать, если упал {service} | What to do when {service} is down |
| Инструкции нет, написать | No instructions yet, write them |
| Задело ещё {n} | {n} more affected |
| ждёт ответа {service}, своего алерта не было | waits for {service}, no alert of its own |
| Что ответил сервер | What the server answered |
| Как это было | What happened |
| Добавить заметку | Add a note |
| Клиентам пока не писали | Customers have not been told |
| {n} подписаны на новости | {n} subscribed to updates |
| Клиентам написали | Customers were told |
| Так уже было | It happened before |
| Помогло: {text} | What helped: {text} |

## Обзор

| Русский | English |
|---|---|
| Сломан {service}, никто не взял | {service} is down, nobody took it |
| {service} чините вы | You are fixing {service} |
| {service} чинит {name} | {name} is fixing {service} |
| Сломано {n}, похоже, причина одна: {service} | {n} are down, likely one cause: {service} |
| Всё работает | Everything works |
| {n} отвечают. Последний сбой был {date} | {n} are answering. The last outage was on {date} |
| Ещё стоит посмотреть, {n} | Also worth a look, {n} |
| Стоит посмотреть, {n} | Worth a look, {n} |
| {channel} не принимает сообщения | {channel} refuses messages |
| {n} алертов ждут | {n} alerts are waiting |
| Агент {name} молчит {duration} | The agent {name} is silent for {duration} |
| {n} проверок ничего не проверяют | {n} checks are not checking |
| Сейчас дежурит | On call now |
| Потом {name}, {period} | Then {name}, {period} |
| За 30 дней | In 30 days |
| Работали | Uptime |
| Сбоев | Outages |
| Берём за | Taken in |
| Чиним за | Fixed in |

## Меню

| Русский | English |
|---|---|
| Список | List |
| Плановые работы | Maintenance |
| Аналитика | Analytics |
| Карта связей | Dependency map |
| Кто от кого зависит. По ней Dozor ищет причину и шлёт один алерт вместо нескольких | What depends on what. Dozor uses it to find the cause and send one alert instead of many |
| Цели | Goals |
| Сколько сервис может не отвечать за месяц | How long a service may be down in a month |
| Можно не отвечать ещё {duration} до конца месяца | {duration} of downtime left this month |
| Запас ещё {duration} | {duration} to spare |

## Дежурства

| Русский | English |
|---|---|
| Сейчас дежурит | On call now |
| Сейчас дежурите | You are on call now |
| Потом | Next |
| Моя смена | My shift |
| Никто | Nobody |
| алерты уйдут админам | admins get the alerts |
| до {day}, {time} | until {day}, {time} |
| с {day}, на неделю | from {day}, for a week |
| Через {n} дней | In {n} days |
| Идёт сейчас | Right now |
| Попросить подменить | Ask for a swap |
| Взять смену сейчас | Take the shift now |
| Подменить кого-то | Cover for someone |
| Отпуск | Vacation |
| Две недели | Two weeks |
| Если дежурный молчит | If there is no answer |
| {name}, сразу | {name}, at once |
| {n} минут тишины | {n} minutes of silence |
| Дежурного нет, поэтому алерт получат админы компании. Назначьте человека, и очередь снова заработает | Nobody is on call, so the company admins get the alert. Assign someone and the rotation works again |
| Как устроена очередь | How the rotation works |
| меняемся каждую {day} в {time} | changes every {day} at {time} |
| Запасной: следующий по очереди | Backup: the next person |
| С {from} до {to} только критичное | From {from} to {to} only critical |

## Инструкция

| Русский | English |
|---|---|
| Что делать, если упадёт {service} | What to do if {service} goes down |
| Напишите для того, кто проснулся ночью и не помнит, как тут всё устроено | Write it for someone who woke up at night and does not remember how things work here |
| Добавить шаг | Add a step |
| Ссылка на подробности | Link to details |
| Паролей сюда не пишите: инструкция уходит в Telegram и на почту | No passwords here: it goes to Telegram and email |
| Похоже на пароль или ключ. Уберите его | This looks like a password or a key. Remove it |
| Как придёт | How it arrives |
| ещё {n} в инциденте | {n} more in the incident |
| Что помогло? | What helped? |
| Дописать в инструкцию | Add to the instructions |

## Тишина

| Русский | English |
|---|---|
| Тишина | Mute |
| Чините? Включите тишину | Fixing it? Mute the alerts |
| Алерты по {service} помолчат, сбои запишем | No alerts about {service}, outages are still recorded |
| Сколько не присылать алерты | How long to stay quiet |
| 30 минут | 30 minutes |
| 1 час | 1 hour |
| 4 часа | 4 hours |
| До утра | Until morning |
| Включить тишину | Mute |
| Тихо до {time} | Muted until {time} |
| Не починится к этому времени: алерт придёт. Сбои всё равно записываем | Still down by then: you get an alert. Outages are recorded anyway |
| Ещё 30 минут | 30 more minutes |
| Вернуть звук | Unmute |
| Дольше суток нельзя: для этого есть «Плановые работы» | No longer than a day: use Maintenance for that |

## Алерты на телефон

| Русский | English |
|---|---|
| Алерты на этот телефон | Alerts on this phone |
| Добавьте Dozor на экран «Домой». iPhone присылает алерты только оттуда | Add Dozor to the Home Screen. iPhone sends alerts only from there |
| Добавьте Dozor на главный экран, чтобы он был под рукой | Add Dozor to the home screen to keep it at hand |
| Нажмите «Поделиться» внизу | Tap Share at the bottom |
| Нажмите меню браузера вверху | Tap the browser menu at the top |
| Открыть с иконки | Open it from the icon |
| Включить алерты? | Turn on alerts? |
| Пришлём, только когда что-то сломалось в вашу смену | Only when something breaks during your shift |
| Телефон запомнил отказ. Включить можно в «Настройки → Уведомления → Dozor» | The phone remembered the refusal. Turn it on in Settings → Notifications → Dozor |
| Проверка: алерт дошёл | Test: the alert got through |
| Настоящий придёт так же | A real one will arrive the same way |
| Режим «Не беспокоить» сам не пробивает. Чтобы ночью было слышно, разрешите в нём Dozor | It does not break through Do Not Disturb. To hear it at night, allow Dozor there |
| На iPhone нужна iOS 16.4 или новее | iPhone needs iOS 16.4 or newer |
| Куда приходят алерты | Where alerts go |
| последняя проверка дошла {ago} | the last test arrived {ago} |
| не принимает уведомления с {date}. Откройте Dozor на нём и включите снова | no notifications since {date}. Open Dozor on it and turn them on again |
| Добавить телефон | Add a phone |
| Наведите камеру. Вход и подсказки откроются на телефоне, код живёт 5 минут | Point the camera. Sign-in and hints open on the phone, the code lives for 5 minutes |

## Алерты из других систем

| Русский | English |
|---|---|
| Алерты из других систем | Alerts from other systems |
| Ваш мониторинг остаётся. Dozor соберёт его алерты, найдёт причину и позовёт дежурного | Keep your monitoring. Dozor collects its alerts, finds the cause and calls the person on duty |
| Вставьте этот адрес в {system} | Paste this address into {system} |
| Отправьте проверочный алерт | Send a test alert |
| Ждём | Waiting |
| Пришёл: {title} | Received: {title} |
| это проверка, дежурного не беспокоили | it is a test, nobody was disturbed |
| Как с ними быть | What to do with them |
| Критичные: алерт дежурному | Critical: alert the person on call |
| Остальные: письмом | The rest: by email |
| К какому сервису отнести | Which service it belongs to |
| Источники | Sources |
| последний алерт {ago} | last alert {ago} |
| адрес создан, но ничего ни разу не пришло | the address exists, nothing has arrived yet |
| из {system} | from {system} |
| Открыть в {system} | Open in {system} |
| {system} прислала {n} за минуту | {system} sent {n} in a minute |

## Срок домена

| Русский | English |
|---|---|
| Домен {domain} | Domain {domain} |
| оплачен до {date}, регистратор {name} | paid until {date}, registrar {name} |
| {n} дней | {n} days |
| реестр не сообщает дату | the registry does not give the date |
| Вписать дату | Enter the date |
| Продлён до {date} | Renewed until {date} |
| Домен {domain} закончится завтра | The domain {domain} expires tomorrow |

## Ссылки

| Русский | English |
|---|---|
| откроется в новой вкладке | opens in a new tab |

## Телефон на лендинге

Те же тексты лежат в макетах, в блоке `W`. Здесь `{x}`, `{a}`, `{b}` это подстановки.

| Русский | English |
|---|---|
| сейчас | now |
| Всё спокойно | All quiet |
| Почта | Mail |
| Свайп вверх | Swipe up |
| Заблокировать телефон | Lock the phone |
| Сломайте что-нибудь | Break something |
| Звук и вибрация | Sound and vibration |
| Сервис | Service |
| База | Database |
| Сертификат | Certificate |
| {x} секунды | {x} seconds |
| {a} мин {b} с | {a} min {b} s |
| Всё работает | Everything is up |
| Пять сервисов отвечают | Five services are answering |
| 99,98% за 30 дней | 99.98% over 30 days |
|  мс |  ms |
| Сервисы | Services |
| Смена | Shift |
| Сегодня ваша смена | You are on call today |
| с {a} по {b} | {a} to {b} |
| Сейчас | Now |
| Вы | You |
| Потом | Next |
| Игорь | Jake |
| Если промолчите | If you stay silent |
| алерт уйдёт Игорю | Jake gets the alert |
| Критично | Critical |
| Последние проверки: сначала всё хорошо, потом сбой | Recent checks: fine at first, then failing |
| Игорь получит через | Jake gets it in |
| Свайп: беру | Swipe to take it |
| Взять инцидент | Take the incident |
| Передать | Pass on |
| Тише | Mute |
| тихо до {x} | muted until {x} |
| Вас не тревожим. Но инцидент не забыт | We won’t disturb you. The incident isn’t forgotten |
| Повторов не будет. Если никто не возьмёт инцидент, его получит Игорь | No repeats. If nobody takes the incident, Jake gets it |
| время ускорено | time is sped up |
| Всё-таки беру | I’ll take it after all |
| Передать Игорю сейчас | Pass it to Jake now |
| уровень 2 из 3 | level 2 of 3 |
| ИС | JM |
| Игорь Савин | Jake Miller |
| получает алерт… | getting the alert… |
| взял инцидент | took the incident |
| Нет, беру сам | No, I’ll take it |
| Ещё раз | Play again |
| Алерт пришёл вам | The alert reached you |
| никто не взял вовремя | nobody took it in time |
| вы передали дальше | you passed it on |
| Алерт ушёл Игорю | The alert went to Jake |
| приложение и Telegram | app and Telegram |
| Игорь взял инцидент | Jake took the incident |
| дальше никого не зовём | nobody else is called |
| ведёте вы | it’s yours |
| Взяли за {x}. Остальных не отвлекли | Taken in {x}. Nobody else was disturbed |
| Алерт у вас | The alert is with you |
| через секунду после проверки | a second after the check |
| Вы взяли инцидент | You took the incident |
| Игорю писать не стали | Jake wasn’t alerted |
| Клиентам написали | Customers were told |
| Написать клиентам | Tell the customers |
| Починил | Fixed |
| Что написать клиентам? | What do we tell the customers? |
| Они увидят | They will see |
| Отправить | Send |
| Назад | Back |
| Выясняем причину | Investigating |
| Мы видим проблему и выясняем причину | We see the problem and are looking for the cause |
| Уже чиним | Fixing it |
| Причину нашли, чиним. Деньги повторно не спишутся | We found the cause and are fixing it. You won’t be charged twice |
| Всё снова работает | Everything is up again |
| Сбой длился | The outage lasted |
| Взяли за | Taken in |
| Клиентам | Customers |
| написали | were told |
| не писали | weren’t told |
| Хочу так же | I want this too |
| Предупреждение | Warning |
| Сертификат скоро закончится | The certificate expires soon |
| auth.company.io работает до {x}. Потом браузеры перестанут его открывать | auth.company.io works until {x}. After that browsers will refuse to open it |
| Это не срочно, поэтому пришло письмо, а не алерт | It isn’t urgent, so it came as an email, not an alert |
| Обновлю сегодня | I’ll renew it today |
| Напомнить завтра | Remind me tomorrow |
| payments-api не отвечает | payments-api is down |
| Приходит 503 вместо 200. Похоже, из-за postgres-main | It returns 503 instead of 200. Likely because of postgres-main |
| Задело 3 сервиса | 3 services affected |
| Оплата может не проходить | Payments may fail |
| Приходит 503 вместо 200 | Returns 503 instead of 200 |
| не отвечает, похоже, причина здесь | not responding, likely the cause |
| 503, проверили дважды | 503, checked twice |
| postgres-main не отвечает | postgres-main is down |
| Это база. Вместе с ней не работают 12 сервисов, но алерт один | It’s the database. 12 services are down with it, yet there is one alert |
| Задело 12 сервисов | 12 services affected |
| и ещё 8 | and 8 more |
| Сайт работает с перебоями | The site is unstable |
| Вместе с ней 12 сервисов | 12 services with it |
| не отвечает, проверили дважды | not responding, checked twice |
| 12 сервисов | 12 services |
| внутри этого же инцидента | inside the same incident |
| auth.company.io, осталось 9 дней | auth.company.io, 9 days left |
| Обычный рабочий день, всё работает | An ordinary working day, everything is up |
| Тихий вечер, всё работает | A quiet evening, everything is up |
| Спокойная ночь, всё работает | A calm night, everything is up |
| Выходной, всё работает | The weekend, everything is up |
| Нажмите на уведомление | Tap the notification |
| Не срочно, поэтому просто письмо. Откройте его | Not urgent, so it’s just an email. Open it |
| Нажмите на любой сервис | Tap any service |
| Это текущая неделя | This is the current week |
| Потяните кружок или нажмите кнопку | Drag the circle or tap a button |
| Повторы молчат, но таймер идёт | Repeats are muted, the timer isn’t |
| Алерт уходит следующему | The alert goes to the next person |
| Инцидент взяли, вас больше не тревожат | Someone took it, you won’t be disturbed again |
| Можно написать клиентам или сразу чинить | Tell the customers or go fix it |
| Клиенты знают. Осталось починить | The customers know. Now fix it |
| Выберите текст, он сразу виден ниже | Pick a text, the preview is below |
| Сломайте ещё что-нибудь | Break something else |
| Так приходит то, что может подождать | This is how things that can wait arrive |
| Договорились. Завтра Dozor проверит сам | Deal. Dozor will check it tomorrow |
| Завтра напомним. Телефон не звонил ни разу | We’ll remind you tomorrow. The phone never rang |

