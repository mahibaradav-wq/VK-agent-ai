# P3.1 — production deployment runbook

Этот документ описывает будущий production deploy. В P3.1 он не выполнялся: не было SSH, DNS, TLS и production-миграций.

Плановая цель контролируемого запуска: `https://24dom-po-polochkam.ru/app`.
`AUTH_URL` и `NEXT_PUBLIC_SITE_URL` задаются как `https://24dom-po-polochkam.ru` без `/app`.
Написание `24dom-po-polockam.ru` (без `h`) — ошибка, не цель.
P3.2 не выполнял SSH, DNS и deploy. Точная последовательность и стоп-критерии: [p32-production-launch-runbook.md](p32-production-launch-runbook.md).

## До установки

1. Отдельное решение владельца, сервер и домен.
2. Docker и Compose на сервере.
3. Firewall: наружу 22/80/443. PostgreSQL и Redis не публиковать.
4. `.env.production` из `.env.production.example` с уникальными секретами.
5. DNS A и при необходимости AAAA на новый сервер.

## Первая установка

```bash
bash scripts/vps-up.sh
curl -fsS https://<домен>/api/health
```

Миграции выполняет `scripts/vps-migrate.sh`, не CMD контейнера. Worker запускает локальный `node_modules/.bin/tsx`, без `npx`.

Caddy в `deploy/Caddyfile` выпускает сертификат Let's Encrypt и продлевает его автоматически. HTTP редиректится на HTTPS.

## Обновление и откат

```bash
bash scripts/vps-pull.sh --plan <sha>
bash scripts/vps-pull.sh --apply <sha>
bash scripts/vps-rollback.sh --plan A
```

`--apply` требует успешный backup. Сценарий B восстанавливает backup, если схема уже изменилась.

## Что остаётся до реального deploy

- подтверждение владельцем сервера, домена `24dom-po-polochkam.ru`, DNS и SHA релиза;
- секреты на сервере;
- DNS/TLS;
- почта `EMAIL_API_*` либо явное решение запуска без писем сброса;
- cron backup и внешняя копия;
- внешний мониторинг `/api/health`;
- отдельное решение по live-публикациям и платному AI;
- отдельное разрешение на сам deploy.
