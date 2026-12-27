# P3.2 — runbook контролируемого запуска

Этот документ сверен с кодом репозитория. Production deploy, SSH, DNS, TLS, миграции живой БД и смена секретов **не выполнялись**.

Плановая цель: кабинет `https://24dom-po-polochkam.ru/app`.
Публичный origin: `https://24dom-po-polochkam.ru`.
Написание `24dom-po-polockam.ru` — ошибка.

Этот runbook не разрешает merge, auto-merge и production deploy.

## Что уже закрыто репозиторием

| Тема | Факт в коде |
|---|---|
| Секреты | `.env.production` в `.gitignore`. Шаблон только с заглушками. `AUTH_SECRET` и `TOKEN_ENCRYPTION_KEY` обязательны, ≥ 32, должны различаться |
| Origin | `SITE_DOMAIN` без `https://`. `NEXT_PUBLIC_SITE_URL` и `AUTH_URL` = `https://$SITE_DOMAIN`, без `/app` |
| TLS | Caddy, Let's Encrypt, `ACME_EMAIL` обязателен и не может быть `@example.com` |
| PostgreSQL | том `postgres_data`, порт 5432 на хост не публикуется |
| Redis | по умолчанию выключен; очередь в PostgreSQL. Профиль `redis` не публикует 6379 |
| Worker | `node_modules/.bin/tsx src/server/queue/worker.ts`, heartbeat 30 с |
| Медиа | том `media_data` → `/app/data/media`, `STORAGE_DRIVER=local` |
| Почта | не SMTP. Нужны `EMAIL_API_KEY`, `EMAIL_API_URL`, `EMAIL_FROM`. Без них письма verify/reset не уходят. `AUTH_DEV_MAILBOX` на публичном сайте запрещён |
| Регистрация | публичная закрыта, пока нет `AUTH_ALLOW_PUBLIC_REGISTRATION=true`. Первый владелец на пустой БД проходит |
| Миграции | 26 каталогов миграций, только `scripts/vps-migrate.sh`. Контейнер app migrate не запускает |
| Backup | `scripts/backup-vps.sh`: dump + media + SHA-256. Секреты в архив не входят |
| Restore | `CONFIRM_RESTORE=YES` и ввод `RESTORE` / `RESTORE_CONFIRM=RESTORE` |
| Health | `GET /api/health` → `{ok, db, storage}` |
| Изоляция | workspace/project проверяются на сервере. Staging отвергает production-домен |
| Live-флаги | `SOCIAL_PUBLISH_LIVE` и `AI_LIVE_ENABLED` по умолчанию выключены |

Вход в кабинет: email и пароль через Auth.js. Отдельного OAuth callback VK/Telegram для логина нет. Ключи сообществ и бота задаются в кабинете, не в env.

## Параметры, которые владелец подтверждает до deploy

Без этих ответов установку не начинать:

1. Сервер: хост, Ubuntu, Docker, Compose, публичный IPv4.
2. Домен именно `24dom-po-polochkam.ru`, не вариант без `h`.
3. DNS A для `@` и `www` уже указывает на этот сервер. AAAA — только если IPv6 реально есть.
4. Firewall: наружу 22/80/443. 5432 и 6379 закрыты.
5. На сервере будет создан `.env.production` mode 600. Секреты владелец генерирует сам, в git и в чат не кладёт.
6. `SITE_DOMAIN=24dom-po-polochkam.ru`
7. `NEXT_PUBLIC_SITE_URL=https://24dom-po-polochkam.ru`
8. `AUTH_URL=https://24dom-po-polochkam.ru`
9. Реальный `ACME_EMAIL`
10. Уникальные `AUTH_SECRET`, `TOKEN_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`
11. `AUTH_DEV_MAILBOX` не задан
12. `AUTH_ALLOW_PUBLIC_REGISTRATION` не равен `true`, если кабинет личный
13. `SOCIAL_PUBLISH_LIVE` не задан
14. `AI_LIVE_ENABLED` не задан
15. Решение по почте: либо заполнены все три `EMAIL_API_*`, либо владелец принимает, что сброс пароля письмом недоступен
16. Каталог backup вне томов, место на диске, внешняя копия
17. SHA релиза, который владелец разрешает выкладывать
18. Первая установка пустой БД или обновление уже существующего тома — это разные команды
19. Кто имеет SSH. Агент Cursor SSH не получает
20. Отдельное письменное разрешение на сам deploy

## Точная последовательность первой установки

Выполняет владелец на выбранном сервере после пункта 20. Агент эти команды на production не запускал.

1. Проверить, что `bash scripts/vps-pull.sh --plan` здесь ещё не нужен: тома пустые, `_prisma_migrations` нет.
2. Склонировать репозиторий, checkout разрешённого SHA.
3. `cp .env.production.example .env.production`, заполнить подтверждённые значения, `chmod 600 .env.production`.
4. Убедиться, что `vps_validate` не ругается: домен, ACME email, AUTH_URL без `/app`, mailbox выключен.
5. `bash scripts/vps-up.sh`
6. Дождаться сертификата Caddy.
7. `curl -fsS https://24dom-po-polochkam.ru/api/health` → `{"ok":true,"db":"up","storage":"up"}`
8. Открыть `https://24dom-po-polochkam.ru/login`, войти владельцем.
9. Открыть `https://24dom-po-polochkam.ru/app`.
10. Проверить, что `/dev/mailbox` закрыт.
11. Проверить worker: контейнер healthy, heartbeat свежий.
12. Снять первый backup: `BACKUP_DIR=/opt/polka-social-backups bash scripts/backup-vps.sh`
13. Не включать live-публикации и платный AI.

`vps-up.sh` только для пустой первой установки. Если том уже содержит миграции, скрипт остановится.

## Обновление уже работающего сервера

```bash
bash scripts/vps-pull.sh --plan <sha>
# только после успешного плана и решения владельца:
bash scripts/vps-pull.sh --apply <sha>
```

`--plan` ничего не пишет. `--apply` делает backup, затем checkout, сборку, migrate и health.

## Откат

- Ошибка приложения без смены схемы: `bash scripts/vps-rollback.sh --plan A`, затем `--apply A`. Базу не restore.
- Ошибка после migrate: сценарий B, restore dump+media той же метки времени, затем предыдущий SHA. Одного `git checkout` недостаточно.

Подробности: [runbooks/rollback.md](runbooks/rollback.md).

## Стоп-критерии

Остановить запуск и не продолжать, если верно хотя бы одно:

- SHA на сервере не совпадает с разрешённым SHA
- `.env.production` содержит `example.com`, пустой `AUTH_URL`, `AUTH_URL` с `/app` или `AUTH_DEV_MAILBOX=true`
- `SITE_DOMAIN` написан как `24dom-po-polockam.ru`
- DNS ещё не указывает на сервер
- `/api/health` не 200 или нет `storage: up`
- `/dev/mailbox` открывается снаружи
- публичная регистрация открыта без решения владельца
- worker unhealthy
- backup не создался или checksum не сошёлся
- migrate завершился ошибкой
- сертификат не выпущен
- любой шаг требует SSH агента, production-секрета в чате или merge без отдельного решения владельца

## Что этот пакет не проверял

Живой HTTPS, DNS, firewall, содержимое production `.env`, production backup, restore на VPS, письма через `EMAIL_API_*`, live VK/Telegram, платный AI.
