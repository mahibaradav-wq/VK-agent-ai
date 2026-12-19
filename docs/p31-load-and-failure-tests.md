# P3.1 — нагрузка и аварийные сценарии

Это изолированные проверки, не промышленный нагрузочный тест.

| Сценарий | Результат |
|---|---|
| 20 параллельных `/api/health` | 20/20 |
| Перезапуск app и worker | media-маркер сохранился |
| Остановка PostgreSQL | `/api/health` вернул 503, после старта health восстановился |
| Перезапуск worker | heartbeat снова свежий |
| Redis start / stop / start | PONG после восстановления, worker heartbeat свежий |
| Нехватка места | `MIN_FREE_BYTES` отверг заведомо большой порог |
| Очередь после Playwright | 8 `PlatformDraftPublishJob` в статусе `completed` |
| Медиа после Playwright | 16 файлов в staging volume |

Полное заполнение диска не моделировалось. Длительный soak worker на часы не выполнялся. Одновременные пользователи проверялись Playwright workers=1 плюс параллельный health, без отдельного load generator.
