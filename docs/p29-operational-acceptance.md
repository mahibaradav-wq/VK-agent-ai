# P2.9 — операционная приёмка

Проверка шла в изолированной среде: локальный PostgreSQL `polka_social`, локальное хранилище `./data/media`, `SOCIAL_PUBLISH_LIVE=false`, `AI_LIVE_ENABLED=false`. Боевые ключи и живая публикация не использовались.

## Запуск

1. `npm run test:acceptance:env` → `ACCEPTANCE ENV: PASS`.
2. Production build, затем `npm start -- --hostname 127.0.0.1 --port 3000`.
3. `GET /api/health` → `{"ok":true,"db":"up"}`.
4. `/login` → 200. Анонимный `/app` → редирект на `/login`.
5. Worker без `REDIS_URL` забирает задачи из PostgreSQL.
6. Локальный Redis на `127.0.0.1:6379` отвечает `PONG`.
7. Каталог хранения доступен для записи.
8. SIGTERM останавливает `next-server` и worker. Повторный старт снова даёт health 200.

## Что подтверждено в UI

Playwright бил по живому production-серверу, не по server actions напрямую.

- Регистрация, вход, выход, повторный вход.
- Создание проекта и пустая мульти-студия.
- Навигация кабинета.
- Идея → пять независимых черновиков.
- Правка, версии, восстановление, медиа, календарь, фильтр площадки, очередь, экспорт текста и файла.
- Пустые и ошибочные состояния.
- Desktop и phone.

Полный сценарий: `e2e/p29-operational-acceptance.spec.ts`.

## Честный статус публикации

Очередь мульти-студии заканчивается `requires_manual_publishing`. Статус `published` в этом прогоне не появлялся. Simulated VK/Telegram и manual export Дзен/TikTok/Instagram не считаются живой публикацией.
