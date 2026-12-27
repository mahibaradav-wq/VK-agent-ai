# План Prisma-миграций

Production-миграции этим заданием не запускались. `Plan`, `Subscription`, `CheckoutSession`, `PaymentEvent` не удаляются.

## Текущая схема

Провайдер: PostgreSQL. Lockfile: `prisma/migrations/migration_lock.toml`.  
В репозитории 26 каталогов миграций. `migrate deploy` на чистой staging-базе применяет все 26.  
`prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma` (отдельная shadow-БД) — различий нет.

## Порядок (уже применённые, только вперёд)

1. `20261012193101_init_auth`
2. `20261012194200_add_project`
3. `20261014181100_add_posts_and_media`
4. `20261014193200_add_schedule`
5. `20261014203000_add_publish_jobs`
6. `20261015180000_add_social_accounts`
7. `20261015194000_add_ai_assistant`
8. `20261015200000_add_analytics_snapshots`
9. `20261016190000_add_collaboration`
10. `20261016200000_add_billing` — создаёт `Plan`, `Subscription`, `CheckoutSession`, `PaymentEvent`, `UsageRecord`
11. `20261021193000_add_platform_admin`
12. `20261022200000_add_workspace_ai_connection`
13. `20261114190000_add_vk_watch`
14. `20261115100000_multiple_ai_connections`
15. `20261116010000_shop_products`
16. `20261118190000_post_platform_variants`
17. `20261123220000_post_requires_manual_check`
18. `20261125220000_user_session_version`
19. `20261126000000_ai_overage_settlement`
20. `20261207120000_add_media_cleanup_job`
21. `20261213170000_media_cleanup_manual_review_status`
22. `20261213200000_media_cleanup_delete_fence`
23. `20261215220000_project_isolation_scope`
24. `20261219120000_multi_platform_studio`
25. `20261219200000_platform_draft_job_project_fk`
26. `20261227120000_p25_ops_security`

Разрушительных `DROP TABLE` для billing-таблиц нет. Коммерческие сценарии отключены в коде; таблицы остаются.

## Совместимость с данными

`migrate deploy` на пустой probe-БД проходит и оставляет `Plan`. Исторический staging-прогон был выполнен на 25 миграциях; после добавления 26-й миграции CI #178 успешно выполнил `prisma migrate deploy` на изолированной CI-БД. Production-миграции не запускались. Существующие кабинеты: `UsageRecord` и `WorkspaceAiConnection` нужны живому AI-учёту; billing-строки могут быть пустыми после отключения регистрации от Plan.

Потенциально опасно в будущем: любое `DROP` / `ALTER … NOT NULL` без default / смена enum. Такие изменения требуют отдельного решения владельца, backup и сценария B.

## Безопасная процедура на VPS (не выполнять в этом задании)

1. `bash scripts/vps-pull.sh --plan <ref>`
2. `bash scripts/backup-vps.sh` и проверить `pg_restore --list` + `tar -tzf` + sha256
3. Только после успешной копии: `BACKUP_VERIFIED=YES bash scripts/vps-migrate.sh`
4. Старт app/worker, `/api/health`
5. При ошибке — `docs/runbooks/rollback.md` сценарий B, не `git checkout` в одиночку

Первый запуск пустой БД: `FIRST_INSTALL=YES bash scripts/vps-migrate.sh` из `vps-up.sh`. Не использовать `vps-up.sh` как обновление существующего сервера.

Запрещено: `prisma migrate reset`, `prisma migrate dev` на production, `prisma db push`.

## Восстановление после неудачной миграции

Если `migrate deploy` остановился:

1. Не стартовать app, пока `_prisma_migrations` и схема не согласованы.
2. Взять backup, снятый **до** migrate.
3. Сценарий B: restore dump+media, затем предыдущий Git SHA / `polka-social:prod-prev`.
4. Не запускать повторный migrate, пока restore не проверен на probe.

App-контейнер больше не вызывает migrate при старте, поэтому простой restart не «дожимает» половину миграции автоматически.
