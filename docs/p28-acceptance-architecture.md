# P2.8 — архитектура приёмки POLKA Social

Документ описывает текущее приложение на ветке интеграции PR #81 и то, как его проверять до любого production-развёртывания. Живые публикации и платный AI в приёмке выключены.

## 1. Модули и зависимости

| Модуль | Путь | Зависит от |
|---|---|---|
| Auth / sessions | `src/modules/auth`, Auth.js | PostgreSQL, `AUTH_SECRET`, mailbox |
| Access / RBAC | `src/modules/access` | WorkspaceMember, Project |
| Projects | `src/modules/projects` | Access, лимит 10 активных проектов |
| Posts studio | `src/modules/posts`, `src/modules/publishing` | Social adapters, Redis/inline queue |
| Multi-studio | `src/modules/studio` | ContentIdea, PlatformDraft, media, calendar |
| Media | `src/modules/media`, `src/server/storage` | local disk or S3, cleanup jobs |
| Calendar | `src/modules/calendar` | Post schedules + PlatformDraft.scheduledAt |
| AI | `src/modules/ai`, `src/server/ai` | provider abstraction, usage, live-guard |
| Watch | `src/modules/watch` | VK watch credentials |
| Worker | `src/server/queue/worker.ts` | Redis optional, PostgreSQL jobs, media cleanup |
| Cabinet UI | `src/app/app/*` | server actions, cookies workspace/project/timezone |

Клиент не вызывает социальные API и не читает секреты. Все чувствительные действия идут через server actions или route handlers.

## 2. Роли и права

Роли: `Viewer` < `Approver` < `Editor` < `Admin` < `Owner`.

- Viewer: просмотр.
- Approver: просмотр + `post.approve`. `ProjectAccess` ограничивает одобрение, не просмотр кабинета.
- Editor: создание и правка постов, медиа, AI generate.
- Admin/Owner: участники, архив проектов, подключение соцсетей и AI.

Проверка прав выполняется на сервере через `requirePermission`. Недостаток прав даёт 403, чужой workspace — 404.

## 3. Изоляция workspace и project

- Данные принадлежат `workspaceId`.
- Медиа, черновики, идеи, соцаккаунты и jobs дополнительно ограничены `projectId`.
- `GET /api/media/[id]` отдаёт файл только для активного workspace и активного проекта; иначе 404.
- Привязка соцаккаунта к черновику требует `account.projectId === draft.projectId`.

## 4. Сущности БД

Основные: User, Session, Workspace, WorkspaceMember, Project, Post, PostVersion, MediaAsset, Schedule, SocialAccount, PublishJob, AIRequest, UsageRecord.

Мульти-студия: ContentIdea 1:N PlatformDraft (unique idea+platform), PlatformDraftVersion, PlatformDraftMedia, PlatformDraftPublishJob (FK на Project).

Очередь постов и очередь черновиков разделены. Idempotency key черновика: SHA-256(`draftId:versionId:platform-draft`).

## 5. AI

- Кабинетный AI: `createAiService`, live только при `AI_LIVE_ENABLED=true` и `AI_MONTHLY_HARD_LIMIT`.
- Студийный AI: `createStudioAiService`. Вызывает generate только у провайдера `mock` или `scripted`. Любой другой провайдер, включая live, даёт template fallback без вызова API.
- Prompt isolation: `studio:<platform>:v1`.
- Без ключа провайдер `unconfigured`. Генерация не имитируется как ответ модели.

## 6. Медиа

Загрузка проверяет magic bytes, тип и размер. Файл пишется в storage, затем в `MediaAsset`. Неприкреплённые файлы снимаются `discardUnattached` с блокировкой. Cleanup jobs удаляют объекты после lease. Приёмка использует `STORAGE_DRIVER=local`.

## 7. Календарь и очередь

Календарь объединяет слоты постов и `PlatformDraft.scheduledAt`. Фильтр `platform` применяется к обоим типам событий. У события черновика нет формы «Перенести» поста.

Очередь постов: inline PostgreSQL или Redis/BullMQ worker. Очередь мульти-студии обрабатывается сразу из server action, не Redis worker.

## 8. Адаптеры площадок

| Площадка | Режим мульти-студии | Успешный статус |
|---|---|---|
| VK | simulated | `requires_manual_publishing`, id `simulated:vk:…` |
| Telegram | simulated | `requires_manual_publishing`, id `simulated:telegram:…` |
| Яндекс Дзен | manual_export | `requires_manual_publishing`, id `manual-export:zen:…` |
| TikTok | manual_export | `requires_manual_publishing`, id `manual-tiktok:…` |
| Instagram | manual_export | `requires_manual_publishing`, id `manual-export:instagram:…` |

`published` выставляется только адаптером с `integrationMode: live`. В мульти-студии live-адаптера нет. Живая отправка VK/Telegram остаётся в основной студии постов и требует `SOCIAL_PUBLISH_LIVE=true`.

## 9. Внешние границы

Не входят в автоматическую приёмку: VK API, Telegram Bot API, Дзен, TikTok Content Posting, Instagram Graph, OpenAI, SMTP, S3 production, Let's Encrypt, VPS SSH.

## 10. Worker и Redis

Без `REDIS_URL` диспетчер Redis не стартует, задачи постов пишутся в PostgreSQL. Worker также чистит медиа и AI settlement spool. Приёмка не требует production Redis.

## Что нельзя проверить автоматически

См. `docs/p28-external-integration-checklist.md`. Автоматика не подтверждает живую публикацию, песочницы площадок и production-инфраструктуру.
