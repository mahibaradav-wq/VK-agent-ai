# P3.1 — итоговый отчёт готовности

P3.0 остаётся PASS пакета production infrastructure readiness и не является production release.

## Статус локальной проверки

Изолированный staging поднят и проверен. Docker image собран. Backup/restore выполнен на тестовых данных.

Локальный `scripts/test-full.sh`: PASS, 15 стадий. Vitest 108 файлов / 684 теста. Acceptance 25. Playwright 37. VPS ops 114. Staging ops 8.

GitHub CI и VPS Readiness проверяются на финальном SHA после push. Это не разрешение на production deploy.

## Исправлено

- Staging-контур отсутствовал.
- Redis profile ломал `compose config` без `REDIS_PASSWORD`.
- PostgreSQL first-init race: ждали только `pg_isready`.
- Production image не содержал `tsx`, потому что `NODE_ENV=production` отбрасывал devDependency; worker вызывал `npx` и зависал без сети.
- Backup через Compose портил архив progress-сообщениями.
- Restore внутри контейнера падал на `set -o pipefail` в dash.
- Host `AUTH_URL` перебивал staging URL, логин уходил на `127.0.0.1:3000`.

## Не выполнялось

SSH, production deploy, production migrations, DNS/TLS, live social API, `SOCIAL_PUBLISH_LIVE`, платный AI, merge PR #81.
