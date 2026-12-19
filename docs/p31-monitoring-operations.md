# P3.1 — мониторинг и эксплуатация

## Что проверяет staging

`bash scripts/staging-health.sh` проверяет:

- HTTP `/api/health` (`ok`, `db`, `storage`);
- `pg_isready`;
- Redis, только если контейнер запущен;
- свежесть worker heartbeat;
- доступность `/app/data/media`;
- свободное место через `MIN_FREE_BYTES`.

Логи контейнеров: json-file, `max-size=10m`, `max-file=5`.

## Процедуры

| Действие | Команда |
|---|---|
| Старт | `bash scripts/staging-up.sh` |
| Стоп | `bash scripts/staging-down.sh` |
| Чистый повтор | `bash scripts/staging-reset.sh` |
| Обновление | `bash scripts/staging-update.sh` |
| Откат образа | `bash scripts/staging-rollback.sh` |
| Backup | `COMPOSE_FILE=docker-compose.staging.yml ENV_FILE=.env.staging BACKUP_DIR=.staging-backups bash scripts/backup-vps.sh` |
| Restore | `scripts/restore-vps.sh` с подтверждением |

## Что не подключено

Внешний мониторинг, pager и cron на сервере не устанавливались. Для production оператор должен проверять `/api/health`, диск, heartbeat worker и возраст последнего backup. Без внешнего сервиса эти уведомления в P3.1 не проверялись.
