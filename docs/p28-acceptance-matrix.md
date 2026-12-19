# P2.8 — матрица трассировки

Requirement → Module → Test → Expected result.

| ID | Requirement | Module | Test | Expected result |
|---|---|---|---|---|
| R1 | Isolated local DB, no production endpoints | env-guard | `src/server/acceptance/env-guard.test.ts`, `npm run test:acceptance:env` | PASS only for local `polka` databases |
| R2 | Destructive reset refuses unsafe env | env-guard | env-guard tests, `scripts/acceptance/reset-db.sh` | Reset aborts on non-local or live flags |
| R3 | Register creates workspace | auth | user-flow + Playwright | Owner workspace exists |
| R4 | Create project | projects | user-flow + Playwright | Active project selected |
| R5 | One idea creates five drafts | studio | `p28-user-flow.test.ts`, `e2e/p28-acceptance.spec.ts` | vk, telegram, zen, tiktok, instagram |
| R6 | Independent draft edits | studio | user-flow, platform tests, Playwright | Other platforms unchanged |
| R7 | Save versions and restore | studio | user-flow, platform tests | New version; restore copies earlier body |
| R8 | Attach / detach media | studio + media | user-flow, Playwright | Link created then removed; ownership stays on project |
| R9 | Media ownership | media | security tests | Cross-project read/attach 403 |
| R10 | Schedule and reschedule | studio + calendar | user-flow, Playwright | `scheduled`, new `scheduledAt` |
| R11 | Calendar platform filter | calendar | user-flow, Playwright | VK filter hides other platforms |
| R12 | Queue idempotency | draft publish | user-flow, security tests | Same job id for same version |
| R13 | Retry failed job | draft publish | existing P2.7 tests + acceptance retry path | Same idempotency key reused |
| R14 | Concurrent processJob | draft publish | security tests | One adapter call, one job row |
| R15 | Simulated/manual queue honesty | adapters | platform tests, Playwright | Status `requires_manual_publishing`, never `published` |
| R16 | Platform export payload | body-json + templates | platform tests | Kind matches platform |
| R17 | One platform failure does not corrupt others | draft publish | user-flow | Telegram stays usable after VK failure |
| R18 | Invalid schedule / empty fields / missing media | studio + timezone | user-flow negative test | 400/404 |
| R19 | Unauthorized and cross-workspace access | access | security tests | 404/403 |
| R20 | Viewer cannot edit | RBAC | security tests | 403 |
| R21 | Session invalidation after password reset | auth | security tests | Old JWT resolves empty |
| R22 | Unsafe file rejected | media validation | security tests | AccessError |
| R23 | Foreign bodyJson does not become VK payload | body-json | security tests | Zen stays `zen_article` |
| R24 | Paid AI blocked | live-guard + ai-service | AI acceptance | AccessError, no AIRequest |
| R25 | Studio mock/template only | studio AI | AI acceptance | mock or template; live generate not called |
| R26 | Prompt isolation | studio prompts | AI acceptance | Distinct `studio:<platform>:v1` |
| R27 | AI monthly limit | ai-service | AI acceptance | Second call rejected |
| R28 | Secret redaction | secrets | security tests | Tokens and AUTH_SECRET redacted |
| R29 | Unsafe SOCIAL_PUBLISH_LIVE / AI_LIVE_ENABLED | env-guard | env-guard + security | Environment refused |
| R30 | Operator can repeat the suite | scripts | `npm run test:acceptance` | Deterministic PASS/FAIL |
| R31 | Existing regression remains | test-full | `scripts/test-full.sh` | Previous stages still run |

## Не автоматизируется сейчас

| ID | Requirement | Why |
|---|---|---|
| M1 | Live VK wall publish | Needs community token and `SOCIAL_PUBLISH_LIVE=true` |
| M2 | Live Telegram channel publish | Needs bot token and channel rights |
| M3 | Zen public API publish | No approved third-party publish API in this product |
| M4 | TikTok Direct Post | Needs approved Content Posting API |
| M5 | Instagram Graph publish | Needs Meta app review and professional account |
| M6 | Paid OpenAI generation | Forbidden in this acceptance package |
| M7 | Production VPS, TLS, backups restore on real host | Deploy/SSH forbidden here |
| M8 | Redis failover on production | No production Redis in acceptance |
