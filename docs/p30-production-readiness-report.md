# P3.0 — отчёт production infrastructure readiness

P2.9 остаётся isolated operational acceptance PASS и не является production release.

## Статус локальной проверки

Локальный `scripts/test-full.sh` после правок: **PASS**, 15 стадий.

| Check | Result | Count |
|---|---|---|
| Prisma validate / generate / migrate | PASS | 25 migrations |
| TypeScript / ESLint | PASS | |
| Vitest | PASS | 108 files, 683 tests |
| Acceptance env + suite | PASS | 6 files, 25 tests |
| Playwright | PASS | 37 tests |
| VPS ops | PASS | 114 |
| Production build / secret scan / static Docker | PASS | Docker daemon на агенте нет |

GitHub CI и VPS Readiness проверяются на финальном SHA после push. Это не разрешение на production deploy.

P3.0 можно считать готовым пакетом инфраструктуры репозитория только вместе с успешной независимой проверкой GitHub. Живой сервер не подтверждался.

## Выполнено в репозитории

- Аудит Compose, Caddy, backup/restore, health, worker, Redis-режима.
- Исправлены подтверждённые дефекты конфигурации: loopback для локальных портов, обязательный пароль БД, ротация логов, heartbeat worker, лимит тела Caddy, health storage, dry-run ротация backup.
- Документы P3.0 описывают фактическое состояние, включая отсутствие Redis в default production stack.

## Дефекты

| ID | Severity | Summary | Status |
|---|---|---|---|
| P30-1 | HIGH | Локальный Compose публиковал PostgreSQL/Redis/MinIO на всех интерфейсах | FIXED: bind `127.0.0.1` |
| P30-2 | HIGH | Production Compose мог стартовать с пустым `POSTGRES_PASSWORD` | FIXED: `:?` required |
| P30-3 | MEDIUM | Нет ротации логов контейнеров | FIXED: json-file 10m × 5 |
| P30-4 | MEDIUM | Worker без healthcheck | FIXED: heartbeat file |
| P30-5 | MEDIUM | `/api/health` не проверял локальное хранилище | FIXED: поле `storage` |
| P30-6 | MEDIUM | Caddy без лимита тела запроса | FIXED: 40MB |
| P30-7 | LOW | Backup не имел ротации комплектов | FIXED: `scripts/backup-rotate.sh`, dry-run по умолчанию |
| P30-8 | MEDIUM | Redis не входит в default production Compose | KNOWN: очередь PostgreSQL; Redis — опциональный профиль |
| P30-9 | MEDIUM | Нет внешнего мониторинга и cron backup | KNOWN: оператор ставит на сервере |
| P30-10 | LOW | Docker daemon недоступен на агенте | KNOWN: только статическая проверка Compose |

## Не выполнялось

SSH, deploy, production migrations, смена DNS/TLS, live social API, `SOCIAL_PUBLISH_LIVE`, платный AI, merge PR #81.

## Для реального production deployment ещё нужно

1. Решение владельца и отдельный сервер. Плановая цель кабинета: `https://24dom-po-polochkam.ru/app`. DNS, TLS и сам сервер этим пакетом не подтверждались.
2. Docker на сервере, firewall, `.env.production` с уникальными секретами.
3. DNS A и при необходимости AAAA.
4. Первая установка `vps-up.sh` и проверка HTTPS health.
5. Cron backup, внешняя копия, пробный restore на стенде.
6. Внешний мониторинг `/api/health` и диска.
7. Отдельное решение по Redis, S3, почте, live-публикациям и платному AI.
