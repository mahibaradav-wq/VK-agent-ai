# Резервное копирование и восстановление

Production Compose хранит PostgreSQL в Docker-томе `postgres_data`, а загруженные файлы — в общем томе `media_data`. Эти тома не являются резервной копией: удаление или повреждение VPS/тома может привести к потере данных.

## Что входит в резервную копию

- PostgreSQL: полный логический dump в формате PostgreSQL custom (`pg_dump -Fc`).
- Медиатека: архив содержимого `/app/data/media`.
- SHA-256: контрольные суммы обоих файлов.

`.env.production` и release metadata (точный Git commit) включаются только в зашифрованный age bundle; в открытые DB/media архивы они не добавляются. Сертификаты Caddy и конфигурация сервера в backup bundle не входят. Закрытый age identity хранится отдельно. Для полного восстановления на новом сервере используйте [runbook чистого VPS](disaster-recovery.md).

## Создание копии на VPS

Из каталога проекта:

```bash
BACKUP_DIR=/opt/polka-social-backups bash scripts/backup-vps.sh
```

Скрипт:
1. Проверяет Compose/env (или probe-переменные), свободное место и доступность PostgreSQL.
2. Останавливает web-приложение и worker, чтобы база и медиатека снимались без параллельных изменений.
3. Создаёт dump PostgreSQL (`pg_dump -Fc`) и проверяет его `pg_restore --list`.
4. Создаёт архив медиатеки и проверяет `tar -tzf`.
5. Пишет SHA-256 manifest, выставляет права `700` на каталог и `600` на файлы.
6. Возвращает ранее работавшие app/worker даже при ошибке копирования; частичная копия удаляется и не помечается успешной.

Изолированная проверка без Docker и без production volumes: `npm run test:vps`. Probe подключается только к allowlist localhost/loopback и БД `polka_vps_probe*`; `VPS_RUNTIME=probe` само по себе недостаточно. Модель: [vps-probe-security.md](../vps-probe-security.md). Подробности отказов — [restore-validation.md](restore-validation.md).

Ожидается короткий перерыв в доступности приложения на время копирования. PostgreSQL остаётся запущенным.

По умолчанию резервные копии сохраняются в `/opt/polka-social-backups`; каталог создаётся с правами доступа владельца. Скрипт не удаляет старые копии автоматически.

## Восстановление

Восстановление разрушительно: текущая база и содержимое медиатеки будут заменены выбранной копией. Сначала убедитесь, что выбраны файлы одной даты, и сохраните текущую копию отдельно.

```bash
CONFIRM_RESTORE=YES \
DB_BACKUP=/opt/polka-social-backups/polka-db-YYYYMMDDTHHMMSSZ.dump \
MEDIA_BACKUP=/opt/polka-social-backups/polka-media-YYYYMMDDTHHMMSSZ.tar.gz \
BACKUP_MANIFEST=/opt/polka-social-backups/polka-YYYYMMDDTHHMMSSZ.sha256 \
bash scripts/restore-vps.sh
```

Скрипт проверит контрольные суммы, читаемость dump и архива, затем потребует вручную ввести `RESTORE`. Приложение и worker остаются остановленными на время восстановления. После завершения проверьте:

- `https://ваш-домен/api/health`;
- вход в кабинет;
- открытие нескольких файлов медиатеки;
- очередь публикаций и статусы постов;
- подключение социальных аккаунтов.

Если восстановление завершилось ошибкой, скрипт не стартует app/worker. Не поднимайте их вручную, пока dump и медиа не проверены. Имена трёх файлов должны содержать один timestamp.

Секреты, `.env.production` и сертификаты Caddy в архив не входят. Прерванный backup не оставляет `.tmp` файлов и не удаляет предыдущие успешные копии.

## Хранение и периодичность

- Держите минимум одну копию вне VPS: отказ диска или удаление сервера не должно уничтожить и резервную копию.
- Для шифрования задайте `BACKUP_AGE_RECIPIENT` (публичный ключ `age1...`). `backup-scheduled.sh` создаст локальный `*.bundle.tar.gz.age`, включающий dump, media, checksum manifest и `.env.production`. Сам скрипт не отправляет файл во внешнее хранилище: после проверки копию необходимо передать за пределы VPS отдельным защищённым способом.
- Закрытый age identity храните отдельно от VPS и резервной копии (offline или защищённый менеджер паролей). Не помещайте закрытый ключ в `.env.production`, Git или каталог backup.
- `BACKUP_DELETE_PLAINTEXT=YES` удаляет локальные незашифрованные DB/media/manifest только после успешного создания encrypted bundle. По умолчанию исходники остаются для проверки.
- Проверка комплекта без изменения базы: `ENCRYPTED_BACKUP=/path/polka-<timestamp>.bundle.tar.gz.age BUNDLE_MANIFEST=/path/polka-<timestamp>.bundle.sha256 AGE_IDENTITY=/secure/age-identity.txt CONFIRM_RESTORE=YES RESTORE_VERIFY_ONLY=YES bash scripts/restore-encrypted-backup.sh`. Полное восстановление: сначала создайте приватный каталог `install -d -m 700 /secure/recovered-config`, затем выполните `ENCRYPTED_BACKUP=/path/polka-<timestamp>.bundle.tar.gz.age BUNDLE_MANIFEST=/path/polka-<timestamp>.bundle.sha256 AGE_IDENTITY=/secure/age-identity.txt RESTORE_CONFIG_OUTPUT=/secure/recovered-config/.env.production CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE bash scripts/restore-encrypted-backup.sh`. Скрипт расшифрует bundle во временный каталог с правами 700, проверит структуру архива (только четыре обычных файла без ссылок и дубликатов) и checksum. `.env.production` будет отдельно экспортирован с правами 600; проверьте домены и секреты до установки на recovery host. Скрипт не заменяет конфигурацию автоматически.
- Требуется установленный `age` (`apt install age`). Потерянный закрытый identity делает bundle невосстановимым.
- Рекомендуемый стартовый режим: ежедневная копия и хранение последних 14 ежедневных копий, плюс отдельная копия перед обновлением приложения или миграциями.
- Периодически выполняйте тестовое восстановление на отдельном сервере/стенде. Наличие dump-файла само по себе не доказывает, что восстановление работает.
- Не храните резервные копии в Git, публичной папке сайта или внутри томов приложения.

Расписание в репозитории: `scripts/backup-scheduled.sh` (проверка checksum, retention, локальный incident log). Скрипт не ставит cron на VPS. Изолированный restore-тест: `VPS_RUNTIME=probe BACKUP_RESTORE_TEST=YES bash scripts/backup-scheduled.sh`.

Ротация локальных комплектов (по умолчанию dry-run, хранит 14 последних timestamp):

```bash
BACKUP_DIR=/opt/polka-social-backups KEEP_BACKUPS=14 bash scripts/backup-rotate.sh
CONFIRM_ROTATE=YES BACKUP_DIR=/opt/polka-social-backups KEEP_BACKUPS=14 bash scripts/backup-rotate.sh
```

Ротация не заменяет внешнюю копию и не проверялась на живом VPS этим заданием.
