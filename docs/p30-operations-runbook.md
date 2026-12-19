# P3.0 — эксплуатационный runbook

Все команды ниже — для будущего сервера после отдельного решения владельца. Это задание их на production не выполняло.

## Старт

1. Заполнить `.env.production` из шаблона. Не коммитить.
2. `bash scripts/vps-up.sh` только на пустой первой установке.
3. Проверить `curl -fsS https://<домен>/api/health`.
4. Убедиться, что `/dev/mailbox` закрыт.

## Остановка и рестарт

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production stop
docker compose -f docker-compose.prod.yml --env-file .env.production up -d
```

App и worker получают 30 с на SIGTERM. Worker дожидается текущего tick.

## Обновление

```bash
bash scripts/vps-pull.sh --plan <sha>
bash scripts/vps-pull.sh --apply <sha>
```

`--apply` делает backup до checkout. Не обходить этот порядок.

## Backup

```bash
BACKUP_DIR=/opt/polka-social-backups bash scripts/backup-vps.sh
BACKUP_DIR=/opt/polka-social-backups KEEP_BACKUPS=14 bash scripts/backup-rotate.sh
```

## Redis

По умолчанию не нужен. Если включают:

```bash
# задать REDIS_PASSWORD, REDIS_URL, QUEUE_DRIVER=redis в .env.production
docker compose -f docker-compose.prod.yml --env-file .env.production --profile redis up -d redis
```

Не публиковать 6379. Пароль Redis не класть в git.

## Инциденты

| Симптом | Действие |
|---|---|
| health 503 `db: down` | проверить контейнер postgres и диск |
| health 503 `storage: down` | проверить том `media_data` и права uid 10001 |
| задачи висят `pending` | worker запущен? heartbeat свежий? |
| Redis недоступен при `QUEUE_DRIVER=redis` | очередь не должна становиться `published`; вернуть Redis или временно убрать `REDIS_URL`, чтобы worker читал PostgreSQL |
| сертификат не выпущен | DNS A/AAAA ещё не указывает на сервер |

Не ставить статус `published` вручную. Не включать live-флаги для «проверки связи».
