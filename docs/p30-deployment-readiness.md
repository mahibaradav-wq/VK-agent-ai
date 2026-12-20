# P3.0 — готовность Docker и выкладки

Проверены файлы репозитория. Образ на этой машине не собирался: Docker daemon недоступен. Статическая проверка: `bash scripts/check-docker-image-composition.sh`.

## Dockerfile

- Node 22, `prisma generate` и `npm run build` на стадии builder.
- Runtime: пользователь `polka` uid 10001, ffmpeg, openssl.
- CMD только `npm start`. Миграции отдельно.
- Том медиа создаётся в образе: `/app/data/media`.

## docker-compose.prod.yml

| Сервис | Restart | Healthcheck | Тома | Порты хоста |
|---|---|---|---|---|
| postgres | unless-stopped | `pg_isready` | `postgres_data` | нет |
| app | unless-stopped | `/api/health` | `media_data` | нет, только expose 3000 |
| worker | unless-stopped | свежесть heartbeat < 30 с | `media_data` | нет |
| caddy | unless-stopped | `caddy version` | Caddyfile, `caddy_data`, `caddy_config` | 80, 443, 443/udp |
| redis | профиль `redis` | `PING` | `redis_data` | нет |

Дополнительно:

- `POSTGRES_PASSWORD` обязателен на этапе Compose.
- Логи json-file: 10 МБ × 5 файлов.
- `security_opt: no-new-privileges:true`.
- `stop_grace_period: 30s` у app и worker.
- Сеть `polka` с IPv6 ULA.

## Локальный docker-compose.yml

PostgreSQL, Redis и MinIO публикуются только на `127.0.0.1`. Это стенд разработки, не production.

## Выкладка

Первая установка: `scripts/vps-up.sh` после заполнения `.env.production`. Повторный `up` отказывается, если уже есть `_prisma_migrations`. Обновление: `vps-pull.sh --plan`, затем `--apply` после решения владельца. GitHub workflow Deploy VPS завершается отказом и не ходит по SSH.

Caddy выпускает сертификат Let's Encrypt сам, когда DNS уже указывает на сервер. Этот шаг на новом домене не выполнялся.

## Staging и production

Изолированный staging есть: `docker-compose.staging.yml`, проект `polka-staging`, база `polka_staging`, HTTP только на `127.0.0.1:8080`. Staging не использует production Compose, `.env.production` и production-домен `24dom-po-polochkam.ru`. Нельзя направлять staging на production `DATABASE_URL`.
