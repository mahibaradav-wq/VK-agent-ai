# POLKA Social — отчёт о завершении разработки и аудита

Дата проверки: 23 декабря 2026, UTC.  
Репозиторий: `mahibaradav-wq/VK-agent-ai`.  
Проверенный `main`: `621ff76a6bb7129e04b621da8e4191a5cf5c4075` (merge PR #85).

Это фактический отчёт по выполненным проверкам. Он **не** объявляет production-запуск завершённым.

Запрещённые действия в этой сессии не выполнялись: SSH на production, production deploy, изменение production-БД, удаление реальных пользовательских данных, живые публикации VK/Telegram, реальные письма, платные AI-вызовы, реальные платежи, смена production-секретов, `npm audit fix --force`.

---

## 1. Итог готовности

| Область | Оценка | Основание |
|---|---|---|
| Код | **Готов к ревью и локальной эксплуатации** | Lease fencing, неизвестный исход публикации, paid AI gate и изоляция проектов на `main`. Typecheck, lint, 691 unit/integration тест — PASS. |
| Тестирование | **Готово для CI/локального стенда** | GitHub CI Test на `621ff76` — success. VPS readiness на SHA PR #85 `0725817` — success. Локально: acceptance, VPS/staging ops, build, Playwright 39, Docker image. |
| Инфраструктура | **Готова как код и локальный Docker; production не проверялся** | Compose, staging config, image `polka-social:ci` собраны локально. Состояние живого VPS неизвестно: SSH запрещён. |
| Production-запуск | **Не готов / заблокирован** | Нет подтверждения владельца на deploy. `SOCIAL_PUBLISH_LIVE` и `AI_LIVE_ENABLED` выключены. Живые интеграции, почта, платежи и production-секреты не проверялись. |

Проект **не** считается полностью завершённым для production-запуска.

---

## 2. Состояние `main`, PR и CI

| Поле | Значение |
|---|---|
| `main` SHA | `621ff76a6bb7129e04b621da8e4191a5cf5c4075` |
| Предыдущий `main` | `f4009fb0a4d08e07dcf924f22caa39181bbe5d3e` (merge PR #81: изоляция проектов и runtime hardening) |
| PR #85 | Слит 2026-12-23T21:29:41Z. Head `07258178d36c4f489db7de03f82d4ce03aefbe45` |
| GitHub CI Test на `main` `621ff76` | **success**, run [51442507938](https://github.com/mahibaradav-wq/VK-agent-ai/actions/runs/51442507938), job Test, 21:29:50–21:35:43 UTC |
| GitHub CI Test на PR #85 `0725817` | **success**, [run 51438173536](https://github.com/mahibaradav-wq/VK-agent-ai/actions/runs/51438173536) |
| GitHub VPS readiness на PR #85 `0725817` | **success**, [run 51438173390](https://github.com/mahibaradav-wq/VK-agent-ai/actions/runs/51438173390) |
| VPS readiness на push в `main` | Не запускается: workflow только `pull_request` и `workflow_dispatch` |
| Открытые PR | [#86](https://github.com/mahibaradav-wq/VK-agent-ai/pull/86) — docs PR с этим отчётом, не влит. Устаревшие #78–#80 и #82–#84 закрыты. |
| GitHub CI Test на PR #86 `67eaca9` | **success**, [run 51445184415](https://github.com/mahibaradav-wq/VK-agent-ai/actions/runs/51445184415) |
| GitHub VPS readiness на PR #86 `67eaca9` | **success**, [run 51445184505](https://github.com/mahibaradav-wq/VK-agent-ai/actions/runs/51445184505) |

### Решения по PR

| PR | Решение | Почему |
|---|---|---|
| #81 | Уже был в `main` (`f4009fb`) | Изоляция проектов и runtime hardening |
| #85 | Слит после зелёных Test и VPS readiness на `0725817` | Lease fencing, unknown-outcome parking, paid AI gate |
| #78, #79, #80, #83 | Закрыты ранее как устаревшие | Нужные изменения уже были на `main`; слепой порт снял бы более новые функции |
| #82 | Закрыт после проверки `main` | Целил в legacy-ветку `cursor/tg-one-post-vk-visual-ee77`. Нужная lease-логика теперь на `main` через #85. Порт #82 на `main` снял бы изоляцию проектов и более новые функции |
| #84 | Закрыт после проверки `main` | Черновик порта lease fencing. На `main` есть уникальный claim token, heartbeat, fenced updates, `lost_lease`, тесты конкуренции |

На `main` подтверждено:

- `claimedBy: \`${workerId}:${randomUUID()}\``
- fenced updates по `claimedBy: claimToken`
- `lost_lease` у worker, потерявшего аренду
- `PlatformDraftPublishJob`: неизвестный исход → `requires_manual_check`, retry только из `failed`
- `skipPaidGate = Boolean(injected)`: передача `connections` не обходит paid gate

---

## 3. Инвентаризация

Рабочий стек: Next.js 16.4.5 App Router, React 19, TypeScript strict, Tailwind CSS v4, Prisma 6.12, PostgreSQL 16. FastAPI/SQLite mock из раннего `main` не является production-кодом.

Основные контуры:

- личный кабинет `/app`: проекты, идеи, студия, multi-studio, календарь, очередь, медиа, AI, аналитика, команда, уведомления, подключения;
- Auth.js, серверные actions и route handlers;
- очередь `PublishJob` в PostgreSQL, опционально BullMQ/Redis;
- адаптеры VK и Telegram; без токена — `integration_not_configured`;
- 25 Prisma-миграций;
- Vitest, Playwright, acceptance, VPS/staging ops.

---

## 4. Архитектура

Документы `docs/architecture.md`, `docs/runbooks/queues.md`, `docs/runbooks/integrations.md`, `docs/implementation-plan.md`, `README.md` приведены к текущему Next.js + PostgreSQL состоянию.

Правила очереди на `main`:

- уникальный токен аренды `workerId:uuid`;
- heartbeat, пока идёт внешняя отправка;
- просроченный `claimed` без начала отправки → `pending`;
- просроченный `processing` → `requires_manual_check`;
- неизвестный внешний исход не ретраится автоматически;
- worker без аренды не перезаписывает чужой результат и archive-cancelled состояние.

---

## 5. База данных и миграции

- `npx prisma validate`: PASS
- `npx prisma generate`: PASS
- `npx prisma migrate deploy` на локальной PostgreSQL 16: PASS, 25 миграций, pending нет
- Изоляция проектов: cookie `polka-project-id`, project-scoped VK Watch и media, composite FK

Production-БД не открывалась и не изменялась.

---

## 6. Auth и изоляция проектов

- Регистрация, подтверждение email через локальный `/dev/mailbox`, сессии Auth.js
- Подмена чужого `workspaceId` / `projectId` / `mediaId` отклоняется на сервере
- Активный проект хранится в `PROJECT_COOKIE` (`polka-project-id`)
- `/admin` только для PlatformAdmin

Живой production `AUTH_DEV_MAILBOX` не проверялся.

---

## 7. Пользовательские функции

Кабинет покрывает проекты, черновики, согласование версии, очередь, медиа, AI-настройку без live-вызова, аналитику без подмены недоступных метрик нулями, команду и уведомления.

Playwright: **39 passed** на `621ff76`.  
Acceptance suite: **PASS** (6 файлов, 25 тестов).

---

## 8. VK и Telegram

- Без токена адаптер возвращает `integration_not_configured`, не фиктивный успех
- Живые публикации требуют строгого `SOCIAL_PUBLISH_LIVE=true`
- Флаг по умолчанию выключен
- Реальные посты VK/Telegram в этой сессии не отправлялись

Фото VK ключом клуба по-прежнему может требовать ручной поток; это известное ограничение продукта, не регрессия этой сессии.

---

## 9. Очередь публикаций и конкуренция

Исправлено и влито через PR #85:

- lease fencing с уникальным claim token;
- heartbeat;
- fenced start/finalize;
- stale `processing` и неизвестный исход → `requires_manual_check`;
- запрет автоповтора при неизвестном исходе;
- worker без аренды не затирает recovered/manual-check/archive состояние;
- multi-studio draft jobs паркуют неизвестный исход и ретраят только `failed`.

Тесты на `main`:

- `lets only one concurrent worker publish the same job`
- `does not let a worker that lost its lease overwrite a recovered manual-check result`
- `parks an unknown draft outcome for manual check and blocks automatic retry`

---

## 10. AI

- Платные вызовы требуют `AI_LIVE_ENABLED=true` и валидный `AI_MONTHLY_HARD_LIMIT`
- `createAiService(..., { connections })` без injected provider не обходит gate
- Без ключа ассистент показывает настройку, не выдуманный текст
- Платные вызовы в этой сессии не выполнялись

---

## 11. Безопасность

- Секреты не читались из production `.env`
- Secret-shaped tracked files scan: PASS
- Staging ops отказывается от live publishing и paid AI
- VPS probe не ходит в production URL
- GitHub Deploy VPS не использует SSH
- `npm audit`: 11 vulnerabilities (9 moderate, 2 critical: `vite`, `cross-spawn`). Force-fix не выполнялся

Остаточные риски, не закрытые этой сессией: CSP/`unsafe-inline`/`unsafe-eval` из прежних аудитов; in-memory login rate limit; нет 2FA; Next.js предупреждает, что convention `middleware` устарела в пользу `proxy`.

---

## 12. Зависимости

`npm audit` на `621ff76`:

- critical: `vite` 8.3.0–8.3.6 (dev server RCE), `cross-spawn` 7.0.0–7.1.0 (Windows spawn)
- moderate: `minimatch` через `typescript-eslint`, `semver` через `bullmq`

Исправление через `npm audit fix` / `--force` не запускалось, чтобы не сломать lockfile без отдельного решения.

---

## 13. UI

Исправлен текст `/app/ideas`: описание VK Watch привязано к проекту, не к «общему рабочему пространству».

Playwright 39 тестов прошли на локальном стенде `621ff76`. Отдельный ручной проход production UI не выполнялся.

---

## 14. Недостающие тесты

Добавлены и находятся на `main`:

- конкурентный захват одной publish job;
- потеря аренды не перезаписывает recovered manual-check;
- неизвестный исход draft job паркуется и не ретраится;
- connections generate path отклоняется без `AI_LIVE_ENABLED`.

---

## 15. Локальные проверки на `621ff76`

Окружение: Node 22.24.0, локальная PostgreSQL 16, `AI_LIVE_ENABLED` и `SOCIAL_PUBLISH_LIVE` не заданы.

| Проверка | Результат |
|---|---|
| Prisma validate / generate / migrate deploy | PASS, 25 миграций |
| `npm run typecheck` | PASS |
| `npm run lint` | PASS |
| Vitest (`RUN_FFMPEG_INTEGRATION=1`) | PASS: 108 файлов, 691 тест, ~288 с |
| Acceptance env + suite | PASS |
| `npm run test:vps` | PASS: 119 + 9 |
| `npm run build` | PASS; предупреждения Turbopack про dynamic filesystem tracing и deprecated middleware |
| Docker composition | PASS |
| Staging compose config | PASS |
| Docker image `polka-social:ci` | PASS (`sudo docker build`, image `sha256:b7cab9d287c75750c2b81dec7bb3464bc4adda07286883dbe1344eb829343b02`) |
| Playwright | PASS: 39 passed |
| Secret scan tracked files | PASS |
| `npm audit` | 11 findings, не force-fixed |

Первая попытка `docker build` без sudo завершилась `permission denied` на docker.sock; повтор через `sudo docker` успешен.

---

## 16. CI, Docker, E2E

- PR #85: Test и VPS readiness зелёные на `0725817` до merge
- `main` `621ff76`: CI Test зелёный
- VPS readiness на самом merge-коммите `main` GitHub не гоняет
- Локальный эквивалент VPS readiness на `621ff76` выполнен и зелёный, включая Playwright и Docker image

---

## 17. Документация

Обновлены в PR #85: architecture, queues, integrations, implementation-plan, README.

Этот файл — итоговый completion report. Копия: Project store `docs/PROJECT_COMPLETION_REPORT.md`.

---

## 18. Финальная проверка `main`

- `HEAD` = `origin/main` = `621ff76a6bb7129e04b621da8e4191a5cf5c4075`
- Lease fencing, unknown-outcome parking и paid AI gate присутствуют
- Открыт docs PR [#86](https://github.com/mahibaradav-wq/VK-agent-ai/pull/86); файл отчёта ещё не на `main`
- GitHub CI Test на `main` `621ff76`: success
- GitHub Test и VPS readiness на PR #86 head `67eaca9`: success
- Production VPS, DNS, firewall, backup restore на живом сервере: не проверялись

---

## 19. Что остаётся владельцу

1. Не включать `SOCIAL_PUBLISH_LIVE` и `AI_LIVE_ENABLED`, пока не согласованы токены и бюджет.
2. Отдельно решить `npm audit` findings без слепого `--force`.
3. Production deploy, SSH, секреты, DNS, живые VK/Telegram, почта и платежи — только после явного подтверждения.
4. Проверить, что на production выключен `AUTH_DEV_MAILBOX`.
5. Влить docs PR [#86](https://github.com/mahibaradav-wq/VK-agent-ai/pull/86), чтобы `docs/PROJECT_COMPLETION_REPORT.md` появился на `main`. На проверенном `main` `621ff76` этого файла ещё нет. Merge этого PR в данной сессии не выполнялся.

---

## 20. Вердикт

Код и проверки стенда доведены до подтверждённого состояния на `main` `621ff76`.  
Production-запуск не выполнен и не разрешён этой работой.
