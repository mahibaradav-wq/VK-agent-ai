# P3.1 — проверка безопасности staging

## Подтверждено

- Staging env отвергает `.env.production`, live publish, платный AI, production-домен `24dom-po-polochkam.ru` и чужую базу.
- App и worker требуют `POLKA_STAGING=true`, отдельные `AUTH_SECRET` и `TOKEN_ENCRYPTION_KEY`, базу `polka_staging`.
- Production Compose не содержит `POLKA_STAGING`.
- PostgreSQL и Redis staging не публикуются на хост.
- HTTP staging слушает только `127.0.0.1:8080`.
- Контейнеры используют `no-new-privileges`.
- Ответы `/login` содержат `X-Frame-Options: DENY` и CSP.
- Логи staging не содержат присваиваний `AUTH_SECRET`, `TOKEN_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`.
- Host `AUTH_URL` больше не перебивает staging env при interpolation Compose.

## Не проверялось

- TLS на реальном домене.
- Firewall реального сервера.
- Внешний secret manager.

Секреты staging создаются локально в `.env.staging` и в отчёт не выводятся.
