# P3.1 — матрица приёмки

| Критерий | Статус | Доказательство |
|---|---|---|
| Staging воспроизводимо поднимается | PASS | `scripts/staging-reset.sh`, health PASS |
| Приложение и сервисы работают | PASS | `/api/health` ok/db/storage up |
| Пользовательские сценарии | PASS | Playwright staging: 27 passed, включая desktop/tablet/phone и пять платформ |
| Миграции | PASS | 25 на чистой базе; повтор на копии с данными без pending |
| Worker и очереди | PASS | heartbeat; 8 draft jobs completed; Redis profile recovered |
| Media persistence | PASS | маркер пережил restart app/worker |
| Backup/restore | PASS | checksum, restore 8 с, битый архив отвергнут |
| Безопасность staging | PASS | env guards, loopback, headers, log scan |
| Аварийные сценарии | PASS | Postgres 503 и recovery, Redis restart, disk guard |
| Docker image собран | PASS | `polka-social:staging` |
| `scripts/test-full.sh` | PASS | 15 стадий; Vitest 108/684; acceptance 25; Playwright 37; VPS ops 114; staging ops 8 |
| GitHub CI / VPS Readiness | после push | проверяется на финальном SHA |
| Production deploy | не выполнялся | вне разрешения P3.1 |

Live-публикации, платный AI, DNS и TLS не включались.
