# Ручное разрешение повторной отправки (P2 / P2.1 / P2.2 / P2.3 / P2.3.1 / P2.3.2)

После неопределённого результата публикации (`requires_manual_check`) автоматический повтор **заблокирован** (P1). Пользователь может **явно разрешить** повтор **одной цели**, проверив площадку вручную.

## Двухфазный протокол (P2.2)

1. **`authorizeManualResend`** — аудит + маркер ожидания `lastError = manual_resend_pending:<publishAttemptId>`, цель остаётся в `requires_manual_check`. Очередь и worker **не** запускаются.
2. **`enqueue`** — под блокировкой той же строки `PublishJob` промотирует цель в `queued` с `manual_resend:<publishAttemptId>` (только при наличии аудита) и переводит job в `pending`.
3. **`claim` / `processJob`** — worker захватывает job только в `pending`; отправляет только цели с `queued` + `manual_resend:` и подтверждённым аудитом.

До шага 2 адаптеры VK/Telegram **не** вызываются, даже если job ошибочно оказался в `pending`.

## Блокировки PostgreSQL (P2.2 / P2.3.1)

### `Post` (целостность версии)

В **`authorizeManualResend`** и **`enqueue`** (manual resend) сначала:

```sql
SELECT id FROM "Post" WHERE id = $1 FOR UPDATE
```

В **`saveDraft`**, если пост в `requires_manual_check` или есть маркеры `manual_resend_*` на целях, та же блокировка **до** создания новой `PostVersion`. Так `saveDraft` и authorize/enqueue не могут менять версию и маркеры в одном окне без сериализации.

### `PublishJob`

В **`authorizeManualResend`**, **`enqueue`** (ветка manual resend) и **`claim`** используется одна и та же строковая блокировка:

```sql
SELECT id, status, "postId", "nextAttemptAt", "attemptCount"
FROM "PublishJob"
WHERE id = $1
FOR UPDATE
```

Семантика:

| Состояние job | `authorizeManualResend` | `claim` |
| --- | --- | --- |
| `pending`, `nextAttemptAt` в прошлом | разрешено, если нет `claimed`/`processing` | разрешено |
| `claimed` / `processing` | `409`, без изменения цели и аудита | отказ |
| `requires_manual_check`, `failed`, `completed` | разрешено (authorize) | отказ до `enqueue` |

Конкурирующие транзакции сериализуются через `FOR UPDATE`. При `P2034` (serialization failure) authorize и claim повторяются до 4 раз; конфликт **не** маскируется успехом.

Порядок в транзакции authorize: **Post** → **PublishJob** → проверки версии → (опциональный тестовый барьер) → аудит + маркер цели.

Тесты (P2.3.1): барьеры `beforePublishJobLockAcquire` / `onPublishJobLocked` + `pg_blocking_pids` через `countSessionsBlockedBy` доказывают, что вторая сессия **ждёт** row lock, а не только завершается без ошибки. После каждого теста — нет `idle in transaction` сессий.

## Целостность версии (P2.3)

Разрешение и повтор привязаны к **`PublishJob.postVersionId`** той попытки, где возник `unknown`:

- `authorizeManualResend` сравнивает текущую `PostVersion` с `attempt.job.postVersionId` (до транзакции, после `FOR UPDATE` и после тестового барьера).
- `enqueue` при manual resend использует **idempotencyKey** исходной версии (`post:<id>:version:<versionId>`), не создаёт новую задачу для другой версии.
- Если текст публикации изменился (`saveDraft` создал новую версию) → **`409`** `MANUAL_RESEND_VERSION_MISMATCH` до постановки в очередь; pending-маркер и аудит не теряются, orphan job не создаётся.
- Worker всегда отправляет контент из `job.postVersionId` (исходная версия), а не «тихо» подменённый черновик.

См. также `docs/publish-post-versions.md`.

## Target-specific разрешение (P2.1)

- Разрешение помечает **только выбранную** цель (сначала `manual_resend_pending:`, после enqueue — `manual_resend:`).
- При наличии таких целей `enqueue` и `processJob` обрабатывают **только** их (по записи аудита `AUTHORIZE_MANUAL_RESEND` для `publishAttemptId`).
- Другие цели в статусе `failed` / `temporary_failure` **не** подмешиваются в тот же прогон.
- `attemptCount` и `maxAttempts` задачи **не сбрасываются** при повторной постановке в очередь только для manual resend.

## Когда доступно

- Статус цели: `requires_manual_check`.
- Последняя попытка по цели: `kind = unknown`, `publishAttemptId` совпадает с этой попыткой.
- Роли: **Owner** или **Admin**.

## Когда запрещено

| Ситуация | Результат |
| --- | --- |
| `telegram_partial`, `vk_manual_photo` | `400` |
| Повторное подтверждение той же попытки | `409` (аудит уже есть) |
| Job в `claimed` / `processing` при authorize | `409` внутри транзакции под lock |
| Устаревший `publishAttemptId` | `409` |
| Изменена версия после `unknown` | `409` (версия не совпадает с job попытки) |

## Пользовательский сценарий

1. «Проверить площадку и разрешить повтор» → чекбоксы → **Подтвердить разрешение**.
2. Баннер: повтор разрешён, **поставьте в очередь** отдельно (`router.refresh()` после Server Action, без перезагрузки страницы).
3. **Поставить в очередь** — только тогда worker может отправить разрешённую цель; состояние job/целей обновляется так же без reload.
4. После promote (`manual_resend:` + job `pending`) кнопка «Поставить в очередь» **скрывается** (`postManualResendNeedsEnqueue`); показывается инфо-баннер. Повторный HTTP `enqueuePost` идемпотентен (тот же `PublishJob`), но UI не предлагает лишнее действие.

**Owner / Editor:** разрешить повтор — только Owner/Admin (`authorizeManualResendPost`). Поставить в очередь после разрешения может любой с `post.update` (в т.ч. Editor) — проверено Vitest и Playwright HTTP.

Отмена диалога не меняет БД.

## Атомарность аудита

Запись `AuditLog` и маркер цели — в **одной** транзакции с lock job. Сбой аудита (в т.ч. тестовый `failAuthorizeAuditLog`) откатывает маркер цели и не меняет job.

## Аудит

`AUTHORIZE_MANUAL_RESEND`, `entityId = publishAttemptId`, в `details`: `dispatchDeferred: true`, `postVersionId`.

## Тесты

| Файл | Назначение |
| --- | --- |
| `publish-manual-resend.test.ts` | сценарии P2 |
| `publish-manual-resend-isolation.test.ts` | изоляция целей P2.1 |
| `publish-manual-resend-concurrency.test.ts` | interleaving + доказательство ожидания row lock (`pg_blocking_pids`), P2034 |
| `publish-manual-resend-version.test.ts` | смена версии до/после authorize, enqueue, сериализация с `saveDraft` |
| `publish-manual-resend-actions.test.ts` | Server Action `authorizeManualResendPost` (Owner/Editor/чужой workspace) |
| `e2e/manual-resend.spec.ts` | UI без reload: authorize → pending → enqueue; Editor; version mismatch |
| `e2e/manual-resend-server-actions.spec.ts` | HTTP `Next-Action`: Editor/anon/stale/foreign/tamper |

## Связь с P1

- `publishNow` → `409`, если есть `requires_manual_check` без разрешения.
- `enqueue` не включает «сырые» `requires_manual_check`; pending/queued manual resend — да.