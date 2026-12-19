# P2.8 — runbook оператора

Этот текст для человека, который проверяет кабинет перед любым production-решением. Не включайте живую публикацию и не вставляйте боевые ключи.

Тестовый пароль seed-пользователя: `password123`. Это локальный тестовый пароль, не секрет production.

## 1. Подготовить среду

1. Нужны Node.js 22, PostgreSQL на `localhost:5432`, пользователь `polka`, база `polka_social`.
2. Скопируйте `.env.acceptance.example` в локальный `.env`, если файла ещё нет. Не копируйте `.env.production`.
3. Проверьте среду:

```bash
npm run test:acceptance:env
```

Ожидание: `ACCEPTANCE ENV: PASS`. Если скрипт пишет `FAIL`, остановитесь. Он отказывается работать с удалённой базой, Redis, `SOCIAL_PUBLISH_LIVE=true` и `AI_LIVE_ENABLED=true`.

4. При необходимости полностью очистить только локальную тестовую базу:

```bash
ACCEPTANCE_RESET=1 npm run test:acceptance
```

Без `ACCEPTANCE_RESET=1` база не удаляется.

## 2. Запустить приложение

```bash
npx prisma generate
npx prisma migrate deploy
npm run build
npm start -- --hostname 127.0.0.1 --port 3000
```

Откройте `http://127.0.0.1:3000/login`. Проверка здоровья: `http://127.0.0.1:3000/api/health` должна вернуть `"ok": true`.

Автоматический прогон:

```bash
npm run test:acceptance
```

UI-сценарий после production build:

```bash
ACCEPTANCE_E2E=1 npm run test:acceptance
```

Полный регресс: `npm run test:full`.

## 3. Создать тестовое пространство

Автоматический seed создаёт `p28.owner@example.test`. Для ручной проверки:

1. Откройте `/register`.
2. Зарегистрируйте новый `*.example.test` email и пароль не короче 8 символов.
3. Если кабинет просит подтвердить почту, откройте `/dev/mailbox?all=1` и нажмите подтверждение.
4. Войдите. Должно открыться рабочее пространство владельца.

## 4. Полный пользовательский поток

1. Создайте проект.
2. Откройте **Мульти-студия**.
3. Создайте идею кнопкой **Создать 5 материалов**.
4. Убедитесь, что видны ВКонтакте, Telegram, Яндекс Дзен, TikTok, Instagram.
5. Измените заголовок и текст каждой карточки, сохраните версию.
6. На одной карточке сохраните вторую версию и восстановите предыдущую.
7. Прикрепите `e2e/fixtures/pixel.png`, затем при необходимости отвяжите.
8. Запланируйте слот, затем перенесите его на другое время.
9. Откройте календарь и отфильтруйте площадку.
10. Нажмите **В тестовую очередь**. Статус не должен стать «опубликовано».

## 5. Проверить пять площадок

Для каждой карточки проверьте поля, предпросмотр, сохранение, очередь.

| Площадка | Что должно быть видно | Честный результат очереди |
|---|---|---|
| ВКонтакте | wall post, тестовая очередь | `requires_manual_publishing` или simulated id |
| Telegram | channel post | то же, simulated |
| Яндекс Дзен | статья / markdown | ручной экспорт |
| TikTok | сценарий, описание, хэштеги | ручной экспорт |
| Instagram | формат, подпись, хэштеги | ручной экспорт |

Надпись «опубликовано» после тестовой очереди — FAIL.

## 6. Медиа и календарь

- Файл виден только в том проекте, куда его загрузили.
- После планирования карточка появляется в календаре.
- Фильтр площадки скрывает чужие события.
- У события мульти-студии нет кнопки **Перенести** как у поста. Перенос делается в карточке черновика.

## 7. Очередь

- Повторное нажатие на ту же версию не должно создавать вторую успешную живую публикацию.
- Ошибка одной площадки не должна менять текст другой.
- Сообщение очереди смотрите в карточке: `Последняя очередь: …`.

## 8. Логи

- Приложение: терминал `npm start`.
- Worker локально: `npm run worker` только если задан локальный Redis.
- Не копируйте в отчёт `AUTH_SECRET`, токены и `DATABASE_URL` с паролем.

## 9. Как читать ошибки

| Сообщение | Значение |
|---|---|
| `ACCEPTANCE ENV: FAIL` | Среда похожа на production или включены live-флаги |
| 404 на медиа | Нет доступа или другой проект; это ожидаемый отказ |
| `requires_manual_publishing` | Тест/ручной экспорт завершён, живой публикации не было |
| `SOCIAL_PUBLISH_LIVE` | Не включать в этой приёмке |
| Пустой `/api/health` / 503 | PostgreSQL недоступен |

## 10. Сброс данных

Только локальная тестовая база:

```bash
bash scripts/acceptance/reset-db.sh
npx tsx scripts/acceptance/seed.ts
```

Скрипт сначала проверяет среду и откажется удалять базу, если `DATABASE_URL` не локальный.

## 11. Журнал приёмки

Скопируйте таблицу и заполните колонки Actual / PASS/FAIL / Evidence.

| Scenario | Action | Expected result | Actual result | PASS/FAIL | Evidence |
|---|---|---|---|---|---|
| Env guard | `npm run test:acceptance:env` | PASS, local DB |  |  |  |
| Seed | `npx tsx scripts/acceptance/seed.ts` | owner, project, 5 drafts |  |  |  |
| Register + project | UI register, create project | Cabinet opens |  |  |  |
| Five drafts | Create idea | Five platform cards |  |  |  |
| Independent edit | Save VK only | Telegram text unchanged |  |  |  |
| Versions | Save twice, restore v1 | Restored text |  |  |  |
| Media | Attach PNG | File attached |  |  |  |
| Schedule | Set future slot | Calendar shows draft |  |  |  |
| Calendar filter | Open `platform=vk` | Only VK events |  |  |  |
| Queue VK | Test queue | Not `published` |  |  |  |
| Queue Zen/TikTok/Instagram | Test queue | Manual export status |  |  |  |
| Negative media | Open foreign `/api/media/id` | 404 |  |  |  |
| Automated suite | `npm run test:acceptance` | PASS |  |  |  |
| Full regression | `npm run test:full` | PASS |  |  |  |
