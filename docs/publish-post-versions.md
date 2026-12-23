# Версии публикации и очередь отправки

## Модель

- Каждое значимое изменение черновика создаёт новую `PostVersion` и помечает предыдущую `supersededAt`.
- `PublishJob` всегда ссылается на конкретную `postVersionId` и idempotency key `post:<postId>:version:<versionId>`.
- `PublishAttempt` принадлежит job и фиксирует исход отправки **этой** версии.

## Согласование

Обычный `enqueue` требует approval **текущей** версии (`assertApprovedVersion`).

## Manual resend после `unknown`

Когда на посте есть `manual_resend_pending:` / `manual_resend:`:

1. Версия для повтора определяется по `PublishAttempt` → `PublishJob.postVersionId`, а не по последнему черновику.
2. Текущая версия должна **совпадать** с версией job; иначе `409` `MANUAL_RESEND_VERSION_MISMATCH` и повтор запрещён.
3. Новая задача для новой версии **не создаётся** в обход проверки.
4. Согласование текущей версии для этого пути не запрашивается отдельно, если версия не менялась (approval остаётся на той же `PostVersion`).
5. **P2.3.1:** `saveDraft` берёт `FOR UPDATE` на `Post` в тех же статусах — правка черновика ждёт завершения authorize/enqueue и не может «проскочить» между проверкой версии и маркером в одной транзакции.
6. **P2.3.2:** после promote UI скрывает лишний enqueue (`postManualResendNeedsEnqueue`); повторный `enqueuePost` по HTTP безопасен (тот же job), но не обязателен.

## Безопасный повторный enqueue (чеклист)

- [ ] Статус цели `requires_manual_check` (или pending/queued manual маркер после authorize).
- [ ] Есть аудит `AUTHORIZE_MANUAL_RESEND` для `publishAttemptId`.
- [ ] Текущая активная `PostVersion.id` = `attempt.job.postVersionId`.
- [ ] Отдельная кнопка «Поставить в очередь» после authorize.
- [ ] Worker обрабатывает только цели с подтверждённым маркером.

Подробности протокола: `docs/publish-manual-resend.md`.