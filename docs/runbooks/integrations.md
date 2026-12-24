# Runbook: интеграции

Каждая интеграция либо готова, либо показывает настройку. Готовность не рисуется при отсутствии credentials.

## Почта

- Dev: `AUTH_DEV_MAILBOX=true` → `/dev/mailbox`.
- Prod: `EMAIL_API_KEY` + `EMAIL_API_URL` + `EMAIL_FROM`. HTTP POST с Bearer.
- Если ничего не задано, in-app уведомление пишется, внешнее письмо не имитируется.

## Telegram Bot API

- Токен только от @BotFather, в кабинете `/app/connections` (старый путь `/app/social-accounts` перенаправляет туда).
- Канал «Дом по полочкам»: `t.me/dom_po_polochkam`. Бот `@dom_po_polochkam_bot` должен быть администратором. Привязка канала не требует повторного токена.
- Публикация: `sendMessage` или `sendPhoto` в chat_id канала. Медиа без картинки не имитируется.
- Пароль аккаунта отклоняется.
- 401 → `token_expired`, 429 → `rate_limit`. Успех только после ответа Bot API.

## ВКонтакте (стена сообщества)

- Ключ доступа сообщества: Управление → Настройки → Работа с API → Создать ключ, право «Стена».
- Сервисный ключ приложения VK ID только читает стены (агент наблюдения). Им `wall.post` не публикует.
- Пароль аккаунта отклоняется.
- Подключение: `/app/connections`, ссылка `vk.com/club…` того же клуба.
- Публикация: официальный `wall.post` с `owner_id=-groupId` и `from_group=1`. Без ключа — `integration_not_configured`, успех не имитируется.
- 5 → `token_expired`, 6/9/10 → временный отказ, 15/27/214 → постоянный отказ.

## Живые флаги

- `SOCIAL_PUBLISH_LIVE` должен быть строго `true`, иначе VK/Telegram не уходят во внешнюю сеть.
- `AI_LIVE_ENABLED` должен быть строго `true` вместе с `AI_MONTHLY_HARD_LIMIT`, иначе платные вызовы, probe без тестового fetch и retry блокируются.
- Mock/simulated адаптеры и локальные spy-тесты не считаются реальной интеграцией.

## AI

- В `/app/ai` Owner/Admin подключают один ключ ChatGPT (OpenAI). Пароль от чата отклоняется.
- ChatGPT делает идеи (Watch), тексты и визуал. С российского IP OpenAI отвечает `unsupported_country` — нужен хостинг в ЕС (этот продукт на Amsterdam).
- Ключ проверяется живым `GET /models` (таймаут 8 с), шифруется на сервере, во frontend не возвращается.
- Без ключа генерация не имитируется.
- Подключение через кабинет (`connections`) не обходит paid gate: без live-флагов generate отклоняется.

## Биллинг

- Личный кабинет не продаёт тарифы и не принимает ЮKassa.
- `BILLING_CHECKOUT_ENABLED`, `YOOKASSA_*` и `BILLING_WEBHOOK_SECRET` не включают оплату.
- `/api/subscription` и `/api/webhooks/billing` отвечают 410.
- Таблицы `Plan` / `Subscription` / `CheckoutSession` / `PaymentEvent` оставлены в PostgreSQL без рабочих сценариев. Учёт AI идёт через `UsageRecord`.

## Хранилище

- `STORAGE_DRIVER=local` пишет в `LOCAL_STORAGE_DIR`.
- `s3` требует endpoint, bucket и ключи. Без них загрузка не притворяется успешной.

## Админка статусов

`/admin/integrations` показывает ready/not-ready без секретов. Если карточка «требуется настройка» — смотрите этот runbook, а не логи с ключами.
