# P3.1 — миграции и rollback

## Что проверено

- Чистая staging-база `polka_staging`.
- `prisma migrate deploy` применил 25 миграций.
- Повторный `migrate deploy` на копии базы с данными: `No pending migrations to apply`.
- Копия сохранила пользователей: 20 записей `User` после Playwright.
- Production `DATABASE_URL` не использовался.

## Порядок

1. Backup.
2. `scripts/vps-migrate.sh` с `BACKUP_VERIFIED=YES`, либо `FIRST_INSTALL=YES` на пустой базе.
3. Health check.

Официальный образ PostgreSQL при первой инициализации принимает соединения и затем перезапускается. `scripts/staging-up.sh` и `scripts/vps-up.sh` ждут успешный `SELECT 1`, а не только `pg_isready`.

## Rollback

- Ошибка приложения без смены схемы: предыдущий образ, без restore БД.
- Ошибка после migrate: restore backup, затем предыдущий образ.

Автоматический down-migration Prisma в репозитории нет. Откат схемы — только restore.
