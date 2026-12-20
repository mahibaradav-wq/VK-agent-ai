# P3.1 — архитектура staging-контура

Изолированный staging не использует production Compose, production volumes и `.env.production`.

## Состав

| Компонент | Реализация |
|---|---|
| Compose | `docker-compose.staging.yml`, project `polka-staging` |
| PostgreSQL | `postgres:16`, база `polka_staging`, порт на хост не публикуется |
| Redis | профиль `redis`, по умолчанию выключен; очередь тогда в PostgreSQL |
| App | образ `polka-social:staging`, `POLKA_STAGING=true` |
| Worker | тот же образ, uid 10001, heartbeat `/tmp/polka-worker-heartbeat` |
| Reverse proxy | Caddy, только `127.0.0.1:8080` |
| Media | volume `staging_media_data` → `/app/data/media` |
| Секреты | `.env.staging`, в git не коммитится |

Сеть: `polka-staging`. Volumes отдельные от production.

## Ограничения контура

- `SOCIAL_PUBLISH_LIVE=false`
- `AI_LIVE_ENABLED=false`
- `AUTH_DEV_MAILBOX=true` только на этом изолированном HTTP-стенде
- Production-домен `24dom-po-polochkam.ru` и ошибочное написание `24dom-po-polockam.ru` запрещены проверкой env
- Production TLS остаётся в `deploy/Caddyfile` и на staging не выпускается

## Очереди

По умолчанию worker читает задачи из PostgreSQL. Профиль Redis проверяется отдельно и после проверки выключается.
