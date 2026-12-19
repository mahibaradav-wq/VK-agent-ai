# Запуск и выкладка

Процедура ниже описывает **локальный** запуск и шаблон VPS. Production deploy, SSH
и миграции живой БД этим заданием не выполнялись.

## Что проверено локально/CI и что нет

Проверяется в GitHub Actions:

- workflow **CI** (`ubuntu-latest`): `npm test`, `typecheck`, `lint`, `prisma migrate`, `bash -n` скриптов;
- workflow **VPS readiness** (`ubuntu-24.04`, без SSH): то же плюс `npm run build`, `npm run test:vps`, Playwright e2e, проверка состава Docker image и отсутствие секретов в git.

Playwright 1.56 не ставит Chromium на `ubuntu-latest` (26.04), поэтому readiness закреплён на 24.04.

- очередь публикаций и stale/manual VK на mocked адаптерах;
- изоляция workspace/project и архив проекта;
- auth, rate limit по `X-Real-IP`, закрытая регистрация;
- fail-closed `AI_LIVE_ENABLED` без живых вызовов OpenAI.

Не проверялось в production и не запускалось этим агентом:

- SSH/Timeweb, миграции живой БД, публикации VK/Telegram, ЮKassa, платные AI-вызовы;
- restore на VPS (скрипт требует `CONFIRM_RESTORE=YES` и ввод `RESTORE`).

Полный отчёт аудита: [docs/personal-cabinet-audit.md](personal-cabinet-audit.md).

## Локально (разработка)

```bash
cp .env.example .env
# задайте AUTH_SECRET (32+ случайных символа) и DATABASE_URL
docker compose up -d
npx prisma migrate deploy
npm install
npm run dev
```

Откройте `http://localhost:3000`. На Windows достаточно `start.bat` (PostgreSQL через Docker, миграции, `npm run dev`). Письма — `/dev/mailbox`. Очередь worker:

```bash
npm run worker
```

Без Docker подойдёт локальный PostgreSQL 16 с тем же `DATABASE_URL`.

## Production build на этой же машине

```bash
cp .env.example .env
# AUTH_SECRET, DATABASE_URL, NEXT_PUBLIC_SITE_URL
# AUTH_DEV_MAILBOX не задавать на настоящем проде
npx prisma migrate deploy
npm run lint
npm run typecheck
npm test
npm run build
npm start -- --hostname 0.0.0.0 --port 3000
```

Проверка:

```bash
curl -fsS http://127.0.0.1:3000/api/health
# {"ok":true,"db":"up","storage":"up"}
```

Отдельно, если сервер уже слушает 3000:

```bash
npm run test:e2e
```

## Выкладка на свой хост и домен

Быстрый туннель Cloudflare (`*.trycloudflare.com`) для продакшена не подходит: адрес меняется и сам истекает. Нужны свой домен и VPS.

Я не могу купить домен или оплатить хостинг с этой машины: нужны ваш аккаунт регистратора и SSH к серверу.

### Что купить

1. **Домен**, например `polkasocial.ru` или `dom-po-polochkam.ru`, у REG.RU, Timeweb или nic.ru.
2. **VPS** Ubuntu 22.04/24.04, от 2 ГБ RAM, открытые порты 22/80/443. Подойдут Timeweb Cloud, Selectel, REG.RU VPS, FirstVDS.

Vercel/Railway для этого проекта хуже: нужны PostgreSQL, воркер очереди, файлы медиатеки и постоянный `AUTH_URL`. Один VPS с Docker закрывает всё.

### DNS

В панели домена создайте A-запись на IP сервера:

| Тип | Имя | Значение |
|---|---|---|
| A | `@` | публичный IPv4 вашего VPS |
| A | `www` | тот же IPv4 (нужна для редиректа `www` → apex в `deploy/Caddyfile`) |

`SITE_DOMAIN` задавайте **без** `www` (например `example.com`). Caddy обслуживает apex и перенаправляет `www.{$SITE_DOMAIN}` на HTTPS apex. Без A-записи `www` выпуск сертификата для `www` будет сбоить.

Подождите, пока `ping ваш-домен.ru` начнёт отвечать с IP сервера. До этого Caddy не получит сертификат.

### На сервере

```bash
sudo apt-get update
sudo apt-get install -y git docker.io docker-compose-v2
sudo usermod -aG docker "$USER"
# перелогиньтесь, чтобы группа docker применилась
git clone https://github.com/mahibaradav-wq/VK-agent-ai.git
cd VK-agent-ai
git pull
cp .env.production.example .env.production
```

В `.env.production` замените заглушки:

```bash
SITE_DOMAIN=ваш-домен.ru
ACME_EMAIL=ваш@email.ru
NEXT_PUBLIC_SITE_URL=https://ваш-домен.ru
AUTH_URL=https://ваш-домен.ru
AUTH_SECRET=$(openssl rand -hex 32)
TOKEN_ENCRYPTION_KEY=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 16)
```

`AUTH_SECRET` и `TOKEN_ENCRYPTION_KEY` должны отличаться. `POSTGRES_PASSWORD` — только символы `A-Z a-z 0-9 . _ ~ -` (hex подходит): Compose вставляет его в `DATABASE_URL` без экранирования. `AUTH_DEV_MAILBOX` не задавайте. Затем:

```bash
bash scripts/vps-up.sh
curl -fsS https://ваш-домен.ru/api/health
# {"ok":true,"db":"up","storage":"up"}
```

`vps-up.sh` поднимает PostgreSQL, отдельно вызывает `scripts/vps-migrate.sh` (`FIRST_INSTALL=YES`) и только потом app/worker/caddy. Если том Postgres уже содержит `_prisma_migrations`, `vps-up.sh` отказывается продолжать — для обновления используйте `vps-pull.sh --plan` / `--apply`. Контейнер app больше не выполняет migrate при старте. App и worker работают от пользователя `polka` (uid 10001), не от root.

Стек: Caddy (HTTPS) → Next.js → PostgreSQL, плюс воркер очереди. Медиа лежат в Docker-томе `media_data`. App/worker запускаются от uid `10001` (`polka`). Если после первого `up` загрузка медиа падает по правам, один раз: `docker compose -f docker-compose.prod.yml --env-file .env.production run --rm -u root app chown -R 10001:10001 /app/data/media`. На хосте должны быть открыты 22/80/443; порт 5432 не публикуется. Живые VK/Telegram публикации требуют `SOCIAL_PUBLISH_LIVE=true` в `.env.production`.

Обновление на уже работающем сервере (не запускать, пока владелец не подтвердит):

```bash
bash scripts/vps-pull.sh --plan <ветка-или-sha>
# после успешного плана и решения владельца:
bash scripts/vps-pull.sh --apply <ветка-или-sha>
```

`--plan` только читает состояние: git, Docker, свободное место (без `mkdir`), ключи env, наличие целевого ref **уже локально**. Он не пишет `previous-sha`, не создаёт каталоги, не делает `git fetch` / checkout, backup, migrate и restart. Если ref нужно сначала скачать — `--plan` останавливается с сообщением. `--apply` записывает SHA, делает backup и только после успешного manifest — checkout, сборку, `vps-migrate.sh` и health-check. Локальный overlay `docker-compose.timeweb.yml` подхватывается, если файл есть на VPS (в git его нет). Остановка: `npm run hosting:down`. Откат: [runbooks/rollback.md](runbooks/rollback.md).

Проверьте вход, что `/dev/mailbox` закрыт, и что `/admin` недоступен обычному Owner. Первый аккаунт на рабочем сайте подтверждается сразу, без письма. Superadmin: `ADMIN_EMAILS` с email уже зарегистрированного пользователя.

Личный кабинет не принимает платежи ЮKassa. `/api/webhooks/billing` отвечает 410 и не обрабатывает уведомления.

Секреты только в `.env.production` на сервере, не в git.

## Почему облачный агент Cursor не заходит на VPS

Это не «права в чате». Cursor крутится на **другой** машине, не на Timeweb. VPS пускает только тех, чей **публичный** SSH-ключ уже лежит в `/root/.ssh/authorized_keys` (или в ключах сервера в панели Timeweb). У облачной машины такого ключа нет, поэтому `ssh root@24dom-po-polochkam.ru` отвечает `Permission denied (publickey,password)`.

Разрешение в переписке ключ на сервер не добавляет. Пароль root в чат не присылайте.

### Один раз: ключ в Timeweb, чтобы агент мог выложить

В [панели Timeweb](https://timeweb.cloud/) откройте VPS → SSH-ключи и добавьте эту строку целиком:

```
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILh3zvl5RyoqR5SDpLTB+MrmDy2amBvOF5921rrcYX2N cursor-agent-polka-deploy
```

Или с компьютера, где вход на сервер уже есть:

```bash
echo 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILh3zvl5RyoqR5SDpLTB+MrmDy2amBvOF5921rrcYX2N cursor-agent-polka-deploy' \
  | ssh root@24dom-po-polochkam.ru 'umask 077; mkdir -p ~/.ssh; cat >> ~/.ssh/authorized_keys'
```

Задание подготовки VPS **не подключается по SSH и не выкладывает сайт**. Ключ на сервер не добавлялся. Следующий этап — только после отдельного подтверждения владельца.

### GitHub Deploy VPS — отключён

Workflow `.github/workflows/deploy-vps.yml` больше не открывает SSH и не запускает `docker compose up --build`. Любой `workflow_dispatch` завершается отказом. Так нельзя обойти `vps-pull.sh --plan` / backup / `--apply` / отдельную миграцию.

Будущая выкладка с GitHub возможна только после **отдельного разрешения владельца**. До этого production deploy — только вручную на VPS:

```bash
bash scripts/vps-pull.sh --plan <ветка-или-sha>
bash scripts/vps-pull.sh --apply <ветка-или-sha>
```

Секреты `VPS_HOST` / `VPS_SSH_KEY` для GitHub пока не используются этим workflow. Не запускайте **Deploy VPS** «для проверки».
