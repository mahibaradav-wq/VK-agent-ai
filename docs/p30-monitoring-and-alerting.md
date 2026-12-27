# P3.0 — мониторинг и журналирование

В репозитории нет установленного Prometheus, Grafana или внешнего pager. Ниже — что уже есть и что оператор должен добавить на сервере.

## Что уже можно проверять

| Сигнал | Как |
|---|---|
| Liveness | `GET /api/live` → `{ok, live}`; без проверки БД |
| Readiness | `GET /api/ready` → db, storage, redis, worker, queue |
| Совместимость | `GET /api/health` → `{ok, db, storage}` |
| Интеграции | `GET /api/integrations` — отдельно от availability |
| PostgreSQL | Compose healthcheck `pg_isready` |
| Worker | heartbeat `/tmp/polka-worker-heartbeat`, Compose healthcheck 30 с |
| Redis | только если включён профиль `redis`: `PING` |
| Caddy | healthcheck `caddy version`; снаружи HTTPS `/api/health` после выпуска сертификата |
| Диск | `df -h`; backup отказывается при нехватке места |
| Ошибки worker | stdout/stderr с префиксом `[polka-worker]`, секреты редактируются |

Health не проверяет Redis, worker и внешние соцсети. Успешный health не означает live-публикацию.

## Журналы

Production Compose ограничивает json-file логи: `max-size: 10m`, `max-file: 5` на сервис. Это не замена централизованному сбору.

Не логировать `.env.production`. Диагностика редактирует `DATABASE_URL`, токены ботов и ключи.

## Что нужно для реального alerting

На выбранном сервере, не в этом задании:

1. Внешний HTTPS-пинг `/api/health` раз в 1 минуту.
2. Проверка `docker compose ps` и unhealthy worker/postgres.
3. Диск > 80%.
4. Возраст последнего backup > 26 часов.
5. Уведомление владельцу: почта или иной канал, без секретов в тексте.

Пока этих проверок нет на хосте, мониторинг production считается не внедрённым.
