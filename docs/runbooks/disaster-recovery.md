# Восстановление POLKA Social на чистом VPS

Этот runbook предназначен для восстановления после полной потери исходного VPS. Он не выполняет SSH, не меняет DNS/firewall и не включает платные AI-вызовы или live-публикации.

## Что должно быть вне VPS

- Зашифрованный комплект `polka-<timestamp>.bundle.tar.gz.age`.
- Его checksum-файл `polka-<timestamp>.bundle.sha256`.
- Закрытый `age` identity, сохранённый отдельно от комплекта.
- Доступ к DNS-панели домена и VPS-провайдеру.

Без закрытого identity восстановление невозможно.

## 1. Новый сервер

Рекомендуется Ubuntu 24.04 LTS, минимум 2 ГБ RAM и диск с запасом под Docker images, PostgreSQL, медиа и временные файлы.

Установите базовые инструменты:

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git age python3 openssl
```

Установите Docker Engine и Compose plugin по официальной инструкции Docker для Ubuntu. В firewall разрешите 80/tcp и 443/tcp. Не открывайте PostgreSQL 5432 и Redis 6379 наружу.

## 2. DNS и перенос комплекта

Направьте A-записи apex-домена и `www` на новый IPv4. Caddy выпустит сертификаты заново, поэтому DNS и порты 80/443 должны быть доступны извне.

Создайте приватный каталог и безопасно перенесите туда bundle, checksum и identity:

```bash
sudo install -d -m 700 -o "$USER" -g "$USER" /opt/polka-recovery
install -m 600 /path/to/polka-<timestamp>.bundle.tar.gz.age /opt/polka-recovery/
install -m 600 /path/to/polka-<timestamp>.bundle.sha256 /opt/polka-recovery/
install -m 600 /path/to/age-identity.txt /opt/polka-recovery/
cd /opt/polka-recovery
sha256sum --check polka-<timestamp>.bundle.sha256
```

Не помещайте identity в Git, `.env.production`, публичный web-каталог или Docker volume приложения.

## 3. Получить recovery-инструменты и проверить комплект

```bash
sudo install -d -m 700 /opt/polka-social
sudo chown "$USER":"$USER" /opt/polka-social
git clone https://github.com/mahibaradav-wq/VK-agent-ai.git /opt/polka-social
cd /opt/polka-social
RESTORE_VERIFY_ONLY=YES \
ENCRYPTED_BACKUP=/opt/polka-recovery/polka-<timestamp>.bundle.tar.gz.age \
BUNDLE_MANIFEST=/opt/polka-recovery/polka-<timestamp>.bundle.sha256 \
AGE_IDENTITY=/opt/polka-recovery/age-identity.txt \
CONFIRM_RESTORE=YES bash scripts/restore-encrypted-backup.sh | tee /opt/polka-recovery/verification.log
```

Проверка должна завершиться успешно и вывести `Application commit: <SHA>`. Извлеките SHA и получите ровно этот commit:

```bash
RELEASE_SHA="$(sed -n 's/^Application commit: \\([0-9a-f]\\{40,64\\}\\).*/\\1/p' /opt/polka-recovery/verification.log)"
test -n "$RELEASE_SHA"
git fetch origin "$RELEASE_SHA"
git cat-file -e "$RELEASE_SHA^{commit}"
git checkout --detach "$RELEASE_SHA"
```

Не подменяйте записанный commit последним `main`: версия приложения должна соответствовать схеме восстановленной БД. Если SHA недоступен в origin — остановитесь.

## 4. Извлечь конфигурацию без изменения БД

`RESTORE_CONFIG_ONLY=YES` расшифровывает и экспортирует конфигурацию, но не подключается к PostgreSQL и не меняет БД/медиа:

```bash
sudo install -d -m 700 -o "$USER" -g "$USER" /opt/polka-recovery/config
RESTORE_CONFIG_ONLY=YES \
ENCRYPTED_BACKUP=/opt/polka-recovery/polka-<timestamp>.bundle.tar.gz.age \
BUNDLE_MANIFEST=/opt/polka-recovery/polka-<timestamp>.bundle.sha256 \
AGE_IDENTITY=/opt/polka-recovery/age-identity.txt \
RESTORE_CONFIG_OUTPUT=/opt/polka-recovery/config/.env.production \
CONFIRM_RESTORE=YES bash scripts/restore-encrypted-backup.sh
install -m 600 /opt/polka-recovery/config/.env.production /opt/polka-social/.env.production
```

Проверьте домен, `AUTH_URL`, `NEXT_PUBLIC_SITE_URL`, `SITE_DOMAIN`, `ACME_EMAIL` и наличие обязательных секретов. Не генерируйте новые `AUTH_SECRET` или `TOKEN_ENCRYPTION_KEY` для обычного восстановления: это может нарушить сессии и расшифрование токенов соцаккаунтов. Не выводите содержимое env в терминал или чат.

## 5. Собрать соответствующий образ приложения

До создания safety snapshot необходимо собрать образ именно того commit, который записан в recovery bundle:

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production build app
```

Это обязательный шаг на чистом VPS: `restore-vps.sh` до замены данных создаёт snapshot медиатеки через временный контейнер сервиса `app`. Без заранее собранного образа snapshot не сможет запуститься. Команда только собирает образ и не запускает приложение или worker.

## 6. Поднять только PostgreSQL

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production up -d postgres
docker compose -f docker-compose.prod.yml --env-file .env.production ps postgres
```

Дождитесь `healthy`. Не запускайте app, worker или Caddy до восстановления данных.

## 7. Восстановить PostgreSQL и медиа

Создайте отдельный закрытый каталог для повторного экспорта конфигурации:

```bash
sudo install -d -m 700 -o "$USER" -g "$USER" /opt/polka-recovery/restore-run
```

Далее выполните разрушительную операцию с явным подтверждением:

```bash
CONFIRM_RESTORE=YES RESTORE_CONFIRM=RESTORE \
ENCRYPTED_BACKUP=/opt/polka-recovery/polka-<timestamp>.bundle.tar.gz.age \
BUNDLE_MANIFEST=/opt/polka-recovery/polka-<timestamp>.bundle.sha256 \
AGE_IDENTITY=/opt/polka-recovery/age-identity.txt \
RESTORE_CONFIG_OUTPUT=/opt/polka-recovery/restore-run/.env.production \
COMPOSE_FILE=/opt/polka-social/docker-compose.prod.yml \
ENV_FILE=/opt/polka-social/.env.production \
bash scripts/restore-encrypted-backup.sh
```

Скрипт проверяет комплект, создаёт safety snapshot, восстанавливает PostgreSQL и медиа, проверяет их согласованность, поднимает app/worker и ждёт внутреннюю готовность. При ошибке приложение и worker должны остаться остановленными.

## 8. Запустить Caddy и проверить

```bash
docker compose -f docker-compose.prod.yml --env-file .env.production up -d caddy
docker compose -f docker-compose.prod.yml --env-file .env.production ps
curl -fsS https://<ваш-домен>/api/health
curl -fsS https://<ваш-домен>/api/ready
```

Caddy data/config volumes не входят в bundle. Сертификаты выпускаются заново. При проблемах проверьте DNS apex и www, firewall, системное время и логи Caddy.

## 9. Приёмка

- [ ] `/api/health` отвечает успешно.
- [ ] `/api/ready` подтверждает app и свежий worker heartbeat.
- [ ] HTTPS-сертификат валиден.
- [ ] Работает вход существующего владельца.
- [ ] Открываются проекты, черновики и календарь.
- [ ] Открываются ранее загруженные медиафайлы.
- [ ] Очередь и статусы задач читаются.
- [ ] Токены соцаккаунтов расшифровываются.
- [ ] `SOCIAL_PUBLISH_LIVE` и `AI_LIVE_ENABLED` остаются выключенными до отдельного решения.
- [ ] Создана новая зашифрованная копия и сохранена вне VPS.

## Не входит в автоматическое восстановление

DNS, firewall, SSH-доступ, закрытый age identity, Caddy certificates/state, внешние прокси, SMTP, S3 и сторонние интеграции. Для Caddy сертификаты выпускаются повторно.

CI проверяет процедуру на изолированной инфраструктуре, но не доказывает доступность VPS-провайдера, DNS, Let's Encrypt или внешних сервисов. Фактическое восстановление на новом VPS — отдельное согласованное упражнение.
