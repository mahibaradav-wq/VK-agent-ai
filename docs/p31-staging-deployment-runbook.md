# P3.1 — staging runbook

Команды выполняются из корня репозитория. Production-сервер не используется.

## Запуск с чистого состояния

```bash
bash scripts/staging-reset.sh
bash scripts/staging-health.sh
```

`staging-reset.sh` удаляет staging volumes, собирает образ, применяет миграции и поднимает app, worker и Caddy.

Первый запуск без удаления volumes:

```bash
bash scripts/staging-up.sh
```

Открыть `http://127.0.0.1:8080`. Health: `http://127.0.0.1:8080/api/health`.

## Остановка

```bash
bash scripts/staging-down.sh
bash scripts/staging-down.sh --volumes
```

## Обновление и откат

```bash
bash scripts/staging-update.sh
bash scripts/staging-rollback.sh
```

Update делает backup в `.staging-backups`, сохраняет предыдущий SHA и тег `polka-social:staging-prev`. Если обновление уже применило миграции, одного отката образа недостаточно: нужен restore backup.

## Проверка

```bash
bash scripts/staging-verify.sh
```

Скрипт не печатает секреты и не включает live-публикации.
