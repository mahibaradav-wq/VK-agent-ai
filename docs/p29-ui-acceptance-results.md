# P2.9 — результаты UI-приёмки

Среда: `http://127.0.0.1:3000`, production `next start`, Playwright Chromium.

## Набор

| Сценарий | Файл | Результат |
|---|---|---|
| Вход, пространство, навигация, пустые состояния, выход | `e2e/p29-operational-acceptance.spec.ts` | PASS |
| Полный путь пяти площадок | тот же файл | PASS |
| Редакторы пяти площадок | тот же файл | PASS |
| Адаптив desktop/phone | тот же файл | PASS |
| Существующий P2.8 UI | `e2e/p28-acceptance.spec.ts` | входит в полный Playwright |

Итог отдельного прогона P2.9 UI+security: **7 passed**.

## Пять площадок

| Площадка | Редактор | Поля | Предпросмотр | Медиа | Версии | Календарь | Экспорт | Очередь |
|---|---|---|---|---|---|---|---|---|
| VK | PASS | заголовок, текст | PASS | attach/detach | restore v2 | filter `vk` | текст + файл | `requires_manual_publishing` |
| Telegram | PASS | заголовок, текст | PASS | attach | независимо от VK | filter `telegram` | текст + файл | `requires_manual_publishing` |
| Яндекс Дзен | PASS | статья | PASS | attach | независимо | filter `zen` | manual export | `requires_manual_publishing` |
| TikTok | PASS | сценарий, описание, хештеги, alt | PASS | attach | независимо | filter `tiktok` | manual export | `requires_manual_publishing` |
| Instagram | PASS | формат, подпись, хештеги, alt | PASS | attach | независимо | filter `instagram` | manual export | `requires_manual_publishing` |

Правка одной площадки не меняла текст другой. Восстановление версии 2 вернуло сохранённый заголовок и текст VK.

## Скриншоты

- `/opt/cursor/artifacts/p29-workspace-home.png`
- `/opt/cursor/artifacts/p29-empty-multi-studio.png`
- `/opt/cursor/artifacts/p29-five-platform-editors.png`
- `/opt/cursor/artifacts/p29-platform-previews.png`
- `/opt/cursor/artifacts/p29-calendar-telegram-filter.png`
- `/opt/cursor/artifacts/p29-queue-manual-status.png`
- `/opt/cursor/artifacts/p29-responsive-desktop.png`
- `/opt/cursor/artifacts/p29-responsive-phone.png`

## Дефект, найденный UI-прогоном

После «Восстановить» сервер сохранял версию, но поля редактора оставались со старым текстом до перезагрузки. Исправлено синхронизацией состояния карточки. Регрессия: полный путь P2.9 проверяет заголовок и текст после restore.
