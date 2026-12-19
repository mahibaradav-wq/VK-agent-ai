# P3.0 — усиление безопасности инфраструктуры

Секреты не читались и не выводились. Проверялись шаблоны, скрипты и код.

## Секреты

- `.env` и `.env.production` в `.gitignore` и `.dockerignore`.
- Шаблон `.env.production.example` содержит только заглушки.
- `AUTH_SECRET` и `TOKEN_ENCRYPTION_KEY` обязательны, ≥ 32 символов, должны различаться.
- `scripts/vps-up.sh` отвергает `AUTH_DEV_MAILBOX=true` и пароль БД с небезопасными символами.
- App и worker в production Compose получают `POLKA_REQUIRE_PROD_SECRETS=true`.
- Скан tracked-файлов ищет `sk-live-`, `whsec_`, приватные ключи и `YOOKASSA_SECRET_KEY=`.

## Сеть и доступ

- Production PostgreSQL без публикации 5432.
- Redis-профиль без публикации 6379.
- Локальный Compose слушает БД/Redis/MinIO только на loopback.
- Caddy принимает тело запроса не больше 40 МБ (видео лимит приложения 32 МБ).
- Приложение выставляет CSP, `X-Frame-Options: DENY`, `nosniff`.
- Caddy добавляет HSTS.
- `/api/media/:id` требует сессию и совпадение workspace/project; чужой файл — 404.
- Админка закрыта для обычного пользователя.

## Rate limit

In-memory на процесс: login 8 / 15 мин, register 20 / 15 мин на production, reset 5. Несколько реплик app не разделяют счётчик. Это ограничение, не кластерный лимит.

## Контейнеры

Runtime не root. `no-new-privileges`. Read-only rootfs не включался: Next.js и worker пишут во временные каталоги и том медиа.

## Что остаётся оператору

- Файл `.env.production` mode 600 на сервере.
- Firewall: наружу только 22/80/443.
- Не включать `SOCIAL_PUBLISH_LIVE` и `AI_LIVE_ENABLED` без отдельного решения.
- Не использовать локальные пароли `polka_dev_password` / `polka_s3_password` на публичном хосте.
