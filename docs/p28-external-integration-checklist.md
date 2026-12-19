# P2.8 — будущая проверка внешних интеграций

Этот список нужен позже, когда появятся официальные кабинеты разработчика. Сейчас эти проверки **не выполнялись**. Песочницы не предполагаются и не обещаются. Ключи сюда не записывать и не присылать в чат.

Перед любым live-тестом отдельно согласуйте бюджет, `SOCIAL_PUBLISH_LIVE` и `AI_LIVE_ENABLED`. По умолчанию оба флага выключены.

## Что нельзя закрыть текущей приёмкой

- Реальная публикация VK / Telegram.
- Публикация Дзен, TikTok, Instagram.
- Платные запросы OpenAI и других live AI.
- Production VPS, TLS, боевой Redis, боевой S3, restore на реальном хосте.

## Контрольный список на будущее

Не заполняйте секреты. В колонке Evidence — только скрин статуса или id тестового поста, без токена.

| Scenario | Needs | Action | Expected result | Actual result | PASS/FAIL | Evidence |
|---|---|---|---|---|---|---|
| VK developer app | VK app + community token | Publish one test wall post from main studio | Official post id, not simulated |  |  |  |
| Telegram bot | Bot token + channel admin rights | Publish one channel post | Message id in the test channel |  |  |  |
| Zen | Confirmed publisher workflow | Manual export then human publish | Material accepted by Zen UI |  |  |  |
| TikTok | Approved Content Posting / sandbox if the vendor actually provides one | Direct Post only after approval | Official publish id |  |  |  |
| Instagram | Meta app, professional account, `instagram_content_publish` | Publish one test media object | Official media id |  |  |  |
| Paid AI | Approved budget, `AI_LIVE_ENABLED`, monthly limit | One cabinet generation | Usage counted, key not shown in UI |  |  |  |
| Live flags off | Staging copy | Leave flags unset | No outbound social/AI publish |  |  |  |

Если у площадки нет sandbox, так и запишите: sandbox unavailable. Не подменяйте simulated id живым успехом.
