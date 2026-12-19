# P2.9 — отчёт Release Candidate

Это операционная приёмка изолированной сборки. Это не разрешение на production, live-публикацию или платный AI.

## Вердикт

Операционный контур кабинета, пяти редакторов, изоляции и восстановления в локальной среде подтверждён после исправления найденных дефектов. Внешние API площадок не вызывались.

Локальный `scripts/test-full.sh` после последней правки: **PASS**, 15 стадий.

| Check | Result | Count |
|---|---|---|
| Prisma validate / generate / migrate | PASS | 25 migrations |
| TypeScript / ESLint | PASS | |
| Vitest | PASS | 107 files, 681 tests |
| Acceptance env + suite | PASS | 6 files, 25 tests |
| Playwright | PASS | 37 tests |
| VPS ops | PASS | 108 |
| Production build / Docker / secret scan | PASS | pre-existing tracing warnings |

GitHub CI и VPS Readiness проверяются на финальном SHA. Это не production-ready.

## Verified functionality

- Старт приложения, health, login, storage, PostgreSQL worker.
- UI: вход/выход, проект, навигация, идея, пять черновиков, версии, restore, медиа, календарь, фильтр, расписание, очередь, экспорт.
- Изоляция пользователей, медиа 404 для чужого, session invalidation.
- Рестарт app/worker, Redis interrupt/recovery, DB interrupt/recovery.

## Simulated functionality

- VK и Telegram в мульти-студии: adapter `simulated`, успех очереди = `requires_manual_publishing`.
- Studio AI: mock/template, без платных вызовов.

## Manual export functionality

- Яндекс Дзен, TikTok, Instagram: подготовка текста/метаданных и ручной экспорт. Direct Post / Graph API не включались.

## Unverified external integrations

- Живой пост VK / Telegram.
- Публикация Дзен, TikTok, Instagram.
- Платный AI.
- Боевой VPS, TLS, production Redis/S3.

См. `docs/p28-external-integration-checklist.md`.

## Defect register

| ID | Severity | Summary | Status |
|---|---|---|---|
| P29-1 | HIGH | Restore не обновлял поля редактора до reload | FIXED |
| P29-2 | HIGH | Logout не инвалидировал JWT | FIXED |
| P29-3 | HIGH | Spool удалённых workspace ретраился бесконечно | FIXED |
| P29-4 | MEDIUM | Первый вход без выбранного проекта показывает «Выберите активный проект» | KNOWN, открытие проекта обязательно |
| P29-5 | LOW | Mailbox отдаёт только 50 последних писем | KNOWN |
| P29-6 | HIGH | Register rate limit 20/15 мин обрывал полный Playwright после добавления P2.9 | FIXED: 80 только при `AUTH_DEV_MAILBOX=true`, production остаётся 20 |

## Known limitations

- Мульти-студия не публикует live даже при `SOCIAL_PUBLISH_LIVE=true`; для VK/Telegram live остаётся основная студия постов, и этот флаг в приёмке выключен.
- GitHub Vitest может пропускать 2 FFmpeg-теста, если `RUN_FFMPEG_INTEGRATION` не задан.
- Production build сохраняет прежние предупреждения Turbopack tracing.

## Remaining risks

- Нет проверки официальных API и модерации площадок.
- Нет проверки production-хоста.
- Очередь simulated/manual нельзя трактовать как доставку в соцсеть.

## Platforms readiness

| Platform | Implemented | Simulated | Manual export | Needs credentials | Needs platform approval | Unimplemented live in multi-studio |
|---|---|---|---|---|---|---|
| VK | editor, schedule, queue | yes | download media | community token for live posts | VK app | live from multi-studio |
| Telegram | editor, schedule, queue | yes | text/media | bot token + channel | bot admin | live from multi-studio |
| Яндекс Дзен | article editor | no | yes | publisher account | Zen workflow | public API |
| TikTok | script/metadata editor | no | yes | Content Posting credentials | Direct Post approval | live publish |
| Instagram | format/caption editor | no | yes | Meta app + professional account | `instagram_content_publish` | live publish |
