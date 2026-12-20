# P3.0 — архитектура production-инфраструктуры

Документ описывает **репозиторий**, не живой сервер. SSH, deploy и обследование ранее использовавшегося хоста не выполнялись. Плановая цель запуска кабинета: `https://24dom-po-polochkam.ru/app`. Написание `24dom-po-polockam.ru` — ошибка.

## Компоненты

| Компонент | Реализация | Где задаётся |
|---|---|---|
| Приложение | Next.js 16, `npm start`, порт 3000 | `Dockerfile`, `docker-compose.prod.yml` |
| База | PostgreSQL 16 + Prisma | том `postgres_data`, порт хоста не публикуется |
| ORM/миграции | `prisma migrate deploy` только через `scripts/vps-migrate.sh` | не при старте контейнера |
| Очередь по умолчанию | `PublishJob` в PostgreSQL, worker poll каждые 5 с | без `REDIS_URL` |
| Redis | опциональный профиль Compose `redis`, BullMQ если задан `REDIS_URL` | `docker-compose.prod.yml`, профиль не стартует сам |
| Worker | `node_modules/.bin/tsx src/server/queue/worker.ts`, uid 10001 | heartbeat `/tmp/polka-worker-heartbeat` |
| Медиа | локальный том `media_data` → `/app/data/media` | `STORAGE_DRIVER=local` по умолчанию |
| S3 | код есть, production Compose MinIO не поднимает | только если заданы `S3_*` |
| Прокси/TLS | Caddy 2, порты 80/443 | `deploy/Caddyfile` |
| Health | `GET /api/health` → `{ok, db, storage}` | 503 если БД или локальное хранилище недоступны |

## Зависимости

```text
Internet → Caddy :80/:443 → app:3000 → PostgreSQL
                              ↓
                         media_data
worker → PostgreSQL (+ optional Redis) → media_data
```

App и worker делят том медиа и каталог AI settlement spool внутри него. Worker ждёт healthy app. Миграции не входят в CMD приложения.

## Ресурсы сервера (оценка, не замер production)

Для личного кабинета без live AI и без live-публикаций:

| Ресурс | Минимум | Комфортно |
|---|---|---|
| CPU | 2 vCPU | 4 vCPU |
| RAM | 4 ГБ | 8 ГБ |
| Диск | 40 ГБ SSD | 80 ГБ SSD, отдельно место под backup вне томов |
| Сеть | публичный IPv4, исходящий HTTPS | IPv6 желателен; Compose-сеть dual-stack |

Нужны открытые 22 (админ), 80 и 443. PostgreSQL и Redis наружу не публикуются.

Оценка не заменяет нагрузочный тест на выбранном VPS.

## Что не входит в текущий production Compose по умолчанию

- Redis не запущен, пока оператор не включит профиль `redis` и не задаст `REDIS_URL`.
- MinIO/S3 не входят в `docker-compose.prod.yml`.
- Внешний мониторинг и cron backup в репозитории не установлены.
