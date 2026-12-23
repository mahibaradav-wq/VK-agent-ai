# P2.9 — runtime и восстановление

Все проверки на локальных сервисах.

## Результаты

| Проверка | Результат |
|---|---|
| Рестарт приложения | health снова 200 |
| Рестарт worker | `[polka-worker] start`, polling PostgreSQL |
| Redis stop | worker пишет `ECONNREFUSED` |
| Redis start | BullMQ снова подключён, `bzpopmin` в `CLIENT LIST` |
| PostgreSQL stop | `/api/health` → 503 `db: down` |
| PostgreSQL start | health 200, worker больше не пишет `P1017` |
| Дубль enqueue | тот же job id |
| Параллельное сохранение VK и Telegram | тексты не смешались |
| Падение одной площадки | соседняя площадка жива (`p28-user-flow`) |
| Битый/чужой файл | отказ валидации |
| Сиротский AI spool | карантин в `orphaned/`, повторный recovery пустой |

Автотесты: `src/modules/acceptance/p29-runtime-reliability.test.ts`, `src/modules/ai/fail-closed-recovery.test.ts`.

## Дефект

После очистки БД 126 spool-файлов ссылались на удалённые workspace. Worker каждые несколько секунд писал `UsageRecord_workspaceId_fkey` и `failed: 126`. Recovery теперь переносит такие файлы в `orphaned/` и не крутит их бесконечно. Если PostgreSQL недоступен, файл остаётся на месте.

## Что не является live-интеграцией

Очередь без `REDIS_URL` идёт через PostgreSQL. Redis проверялся отдельно на localhost. Боевой Redis не использовался.
