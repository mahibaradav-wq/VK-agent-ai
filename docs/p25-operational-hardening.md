# P2.5 — эксплуатационное усиление POLKA Social

Репозиторный runbook. Пользовательский отчёт пишется отдельно. Этот файл не объявляет production готовым.

## Health

- `GET /api/live` — liveness процесса, без БД.
- `GET /api/ready` — БД, storage, Redis если `QUEUE_DRIVER=redis` или задан `REDIS_URL`, heartbeat worker, состояние очереди.
- `GET /api/health` — совместимый alias готовности `{ok, db, storage}`.
- `GET /api/integrations` — конфигурация внешних интеграций, не влияет на availability.
- Compose healthcheck приложения смотрит `/api/live`. Выкладка ждёт `/api/ready`.

## Backup

`scripts/backup-scheduled.sh` снимает копию, проверяет SHA-256, ротирует retention и пишет локальный статус. Cron на production VPS этим заданием не ставится. `INSTALL_PRODUCTION_CRON=YES` отвергается. Изолированный restore-тест: `VPS_RUNTIME=probe BACKUP_RESTORE_TEST=YES`.

## Restore

Перед заменой снимается snapshot текущих БД и медиа. При ошибке на любом этапе snapshot возвращается, app/worker остаются остановленными.

## Security

- CSP nonce + `strict-dynamic` в middleware.
- Rate limit в PostgreSQL (`RateLimitBucket`).
- Опциональный TOTP на `/app/security`. Пароль по-прежнему обязателен.

## TOKEN_ENCRYPTION_KEY

`scripts/rotate-token-encryption-key.ts` только для локальной БД с `CONFIRM_ROTATE_TOKEN_KEY=YES` и `ISOLATED_ROTATION=YES`. Production-секреты не ротируются.

## Monitoring

`scripts/monitor-availability.sh`, `scripts/monitor-backup.sh`, `scripts/monitor-ops.sh`, `scripts/incident-notify.sh`. Письма и live pager выключены.
