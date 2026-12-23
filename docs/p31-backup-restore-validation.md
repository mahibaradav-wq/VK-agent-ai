# P3.1 — проверка backup и restore

Проверка выполнена на изолированном staging, не на production.

## Фактический сценарий

1. Чистый staging deploy и миграции.
2. Маркер в media volume.
3. `scripts/backup-vps.sh` с staging Compose.
4. Проверка SHA-256.
5. Изменение маркера и создание лишней таблицы.
6. Restore с `CONFIRM_RESTORE=YES` и `RESTORE_CONFIRM=RESTORE`.
7. Маркер восстановлен, лишняя таблица исчезла, `/api/health` снова `ok`.

## Измерения этого прогона

| Показатель | Факт |
|---|---|
| Backup | 8 с |
| Restore | 8 с |
| Dump PostgreSQL | 133151 байт |
| Архив media | 169 байт |
| Набор | пустой staging плюс один маркер |

Это измерение маленького изолированного набора. Оно не является production RTO для большого каталога media.

Неполный backup с испорченным архивом был отвергнут по checksum. Ротация `scripts/backup-rotate.sh` проверена в dry-run.

## Найденные и исправленные дефекты restore

- `docker compose run` писал progress в stdout и портил tar/dump.
- restore внутри контейнера вызывал `sh` с `pipefail`, которого нет в dash.

## Ограничения

Off-site копия, cron и restore на новом сервере не выполнялись. Целевые RPO 24 ч и RTO 2–4 ч из P3.0 остаются целями, не результатом этого прогона.
