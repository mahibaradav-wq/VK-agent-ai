# Мульти-студия POLKA Social

Одна **ContentIdea** порождает пять записей **PlatformDraft** (vk, telegram, zen, tiktok, instagram) с независимыми **PlatformDraftVersion**.

## Интеграции

| Площадка   | Режим в POLKA | Примечание |
|-----------|---------------|------------|
| VK        | official + simulated queue | Живая публикация — основная студия постов; из мульти-студии — тестовая очередь при `SOCIAL_PUBLISH_LIVE` ≠ `true`. |
| Telegram  | official + simulated queue | То же. |
| Яндекс Дзен | manual_export | Подготовка и экспорт; публичный API для сторонних редакторов ограничен. |
| TikTok    | manual_export | Content Posting API / Direct Post требуют одобрения приложения. |
| Instagram | manual_export | Graph API — бизнес-аккаунт, Meta OAuth, `instagram_content_publish`. |

Mock-адаптеры не выдаются за живые интеграции: после тестовой очереди статус черновика `requires_manual_publishing`, external id остаётся simulated/manual. Статус `published` выставляется только адаптером с `integrationMode: live`.

## Маршруты

- `/app/multi-studio` — список идей и создание
- `/app/multi-studio/[ideaId]` — пять редакторов

## Очередь

`PlatformDraftPublishJob` — отдельная от `PublishJob` постов; idempotency key по draft + version.

## P2.5 (завершение)

- Медиа: загрузка/отвязка в панели черновика (`uploadPlatformDraftMedia`, `attachMedia`).
- Версии: восстановление (`restoreVersion`).
- Календарь: `scheduledAt` на `PlatformDraft`, события `kind: platform_draft` в `calendar-service.list`.
- TikTok / Instagram: отдельные поля UI (`TikTokDraftFields`, `InstagramDraftFields`).
- AI: `studio-ai-service` + mock-провайдер (`name: mock|scripted`), без платных вызовов по умолчанию.