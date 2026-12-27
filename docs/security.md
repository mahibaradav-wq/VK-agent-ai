# Обзор безопасности Polka Social

Документ этапа 14. Это разбор фактических границ текущей реализации, а не сертификат соответствия.

## Что проверяется на сервере

- Доступ к `/app` и `/admin` требует сессии Auth.js.
- Права workspace проверяются в сервисах, а не только в UI. Чужой `workspaceId` / `projectId` / `postId` отклоняется.
- Платформенная админка использует `PlatformAdmin`. Роль Owner в workspace сюда не пускает.
- Токены соцаккаунтов шифруются AES-256-GCM отдельным `TOKEN_ENCRYPTION_KEY`; в production он обязателен и не должен совпадать с `AUTH_SECRET`.
- Для бесшовного перехода старые токены, зашифрованные прежним fallback `AUTH_SECRET`, остаются доступны только на расшифровку. Новые токены шифруются выделенным ключом.
- Пароли Telegram/VK не принимаются.
- Коммерческий биллинг из рабочего приложения исключён: `/api/subscription` и `/api/webhooks/billing` отвечают 410, `BILLING_CHECKOUT_ENABLED` ничего не включает.
- AI-ключи, S3 и почтовый провайдер остаются на сервере. Без credentials адаптер не имитирует успех.

## Что добавлено на этапе 14

- Заголовки: `X-Frame-Options: DENY`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`. CSP с nonce задаёт middleware.
- `robots.txt` закрывает `/app`, `/admin`, `/dev`, `/api`.
- Старт процесса проверяет, что `AUTH_SECRET` не короче 32 символов и не является заглушкой.
- Формы входа, регистрации, сброса пароля и контактов ограничивают частоту запросов по IP. Caddy перезаписывает `X-Real-IP` адресом TCP-клиента; приложение не доверяет пользовательскому `X-Forwarded-For`. Счётчик хранится в PostgreSQL (`RateLimitBucket`) и общий для процессов, которые смотрят в одну БД.
- `/api/live` — liveness. `/api/ready` — БД, storage, Redis при использовании, worker, очередь. `/api/health` остаётся совместимым `{ ok, db, storage }`. `/api/integrations` не влияет на availability. Секреты в JSON не печатаются.
- Локальный почтовый стенд не упоминает имена секретов на странице.
- Публичная регистрация закрыта, пока `AUTH_ALLOW_PUBLIC_REGISTRATION` не равен `true`. Первый владелец на пустой БД и email с действующим приглашением регистрируются. Существующие пользователи входят как раньше.
- Платные вызовы OpenAI и чтение баланса ChatGPT выключены, пока `AI_LIVE_ENABLED` не равен `true`. Счётчик `DEFAULT_MONTHLY_LIMIT=0` сам по себе безлимитен и не заменяет бюджет.

## Остаточный риск

- Production CSP: nonce и `strict-dynamic`, без `'unsafe-inline'`. В `next dev` остаётся `'unsafe-eval'`.
- TOTP необязателен и не заменяет пароль. Восстановление доступа — резервные коды, показанные один раз при включении.
- HSTS нужно включать на HTTPS-прокси, не в локальном `npm start` по HTTP.
- Rate limit в PostgreSQL переживает рестарт процесса. Несколько инстансов с разными БД счётчик не делят.
- `AUTH_DEV_MAILBOX=true` в настоящем production откроет `/dev/mailbox`. В проде флаг должен быть выключен, а письма (verify/reset/invite) идут через HTTP-адаптер (`EMAIL_API_*`).
- Живые публикации VK/Telegram fail-closed: без `SOCIAL_PUBLISH_LIVE=true` сетевые адаптеры не вызывают API (тесты с injected transport обходят gate).
- После сброса пароля `sessionVersion` пользователя увеличивается; JWT со старой версией отклоняется.
- In-memory rate limit и health не заменяют WAF, backup и мониторинг инцидентов.
- Обновление VPS: `scripts/vps-pull.sh --plan` только читает состояние; `--apply` пишет SHA и идёт дальше только после успешного backup. Миграции — отдельный `scripts/vps-migrate.sh`, не старт контейнера. Откат: [runbooks/rollback.md](runbooks/rollback.md). GitHub **Deploy VPS** отключён и не SSH.
- Probe-режим тестов: строгая allowlist localhost/loopback, а не поиск подстрок production-hostname. `VPS_RUNTIME=probe` недостаточно. См. [vps-probe-security.md](vps-probe-security.md).
- Firewall на VPS: открыть 22/80/443. PostgreSQL и Redis в production Compose не публикуются на хост. Не открывать 5432 в интернет.
- `AUTH_DEV_MAILBOX`, совпадающие `AUTH_SECRET`/`TOKEN_ENCRYPTION_KEY` и URL-небезопасный `POSTGRES_PASSWORD` блокируются `vps-up.sh`.

## Секреты

Не коммитить `.env`. В репозитории только `.env.example` с заглушками. Страницы и JSON админки не должны содержать `AUTH_SECRET`, пароль БД, `sk-`, `whsec_`, `Bearer` и ключи провайдеров. Проверка: `npm test` и `npm run test:e2e`.

Хранение на VPS: `.env.production` mode `600`, не в Git и не в backup-архиве. Ротации ключей в коде нет.

- Смена `AUTH_SECRET` инвалидирует текущие JWT-сессии. Старые токены соцаккаунтов, зашифрованные прежним `AUTH_SECRET`, читаются только пока этот ключ ещё задан как legacy.
- Смена `TOKEN_ENCRYPTION_KEY` без перешифровки ломает расшифровку токенов, сохранённых новым ключом. Сначала расшифровать текущим ключом, записать новым, затем заменить env и перезапустить app/worker.
- Смена `POSTGRES_PASSWORD` требует согласованного обновления `.env.production` и роли PostgreSQL; Compose собирает `DATABASE_URL` из этого пароля.
- Не менять `AUTH_SECRET` / `TOKEN_ENCRYPTION_KEY` во время rollback: backup их не содержит.
