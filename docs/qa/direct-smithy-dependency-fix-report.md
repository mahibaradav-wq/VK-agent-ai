# Direct `@smithy/node-http-handler` dependency fix — QA report

**Repository:** `mahibaradav-wq/VK-agent-ai`  
**Pull request:** [#79](https://github.com/mahibaradav-wq/VK-agent-ai/pull/79) (Draft — not merged)  
**Base → head:** `qa/project-specific-watch-brand-20261205` ← `fix/direct-smithy-http-handler-dependency`  
**Unrelated:** PR **#78** was not modified.

## Git state

| | SHA / note |
|---|------------|
| Base (branch point) | `43f0e055b97dea84b0bdffa99185187cddda9847` |
| Fix commit | `33651f457b34f0749be7ca8492c4b501780882dc` — `fix: declare smithy node http handler dependency` |
| Branch | `fix/direct-smithy-http-handler-dependency` published on `origin` |
| Working tree after fix commit + push | Clean (no uncommitted dependency changes) |

Subsequent documentation-only commits on the same branch should update this report without changing `package.json` or `package-lock.json`.

## Changed files (fix commit)

- `package.json` — `"@smithy/node-http-handler": "^4.12.1"` in `dependencies`
- `package-lock.json` — updated via `npm install` / `npm ci` (not hand-edited)
- `docs/qa/direct-smithy-dependency-fix-report.md` — this report

No changes to `src/**` or S3 driver code.

## Dependency

| Package | Declared | Resolved (`npm ls`) |
|---------|----------|---------------------|
| `@smithy/node-http-handler` | `^4.12.1` in `dependencies` | **4.14.2** (direct + deduped under `@aws-sdk/client-s3`) |

**Rationale:** `src/server/storage/s3-storage.ts` imports `NodeHttpHandler` from `@smithy/node-http-handler`; declaring it as a direct dependency avoids relying on transitive hoisting alone.

## Verification commands and results

Verification below was run on branch `fix/direct-smithy-http-handler-dependency` before the fix commit; results apply to the dependency change in `33651f457b34f0749be7ca8492c4b501780882dc`.

| Step | Command | Exit |
|------|---------|------|
| Clean install | `npm ci` | 0 |
| Typecheck | `npm run typecheck` | 0 |
| Lint | `npm run lint` | 0 |
| Prisma schema | `npx prisma validate` | 0 |
| Migration drift | `npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url "$DATABASE_URL" --exit-code` | 0 (no difference) |
| Direct dep tree | `npm ls @smithy/node-http-handler` | direct **4.14.2** at project root |
| Tests | `RUN_FFMPEG_INTEGRATION=1 npm test` | 0 |

**Test DB:** localhost `polka_social` (isolated; not production).

### Test summary

| Metric | Count |
|--------|------:|
| Test files | 78 passed |
| Tests | **504 passed**, 0 failed, 0 skipped |

### CI (GitHub)

After push of `33651f457b34f0749be7ca8492c4b501780882dc`:

| Check | Result |
|-------|--------|
| CI / Test | success |
| VPS readiness / Readiness checks | success |

## Limitations and notes

- PR **#79** remains **Draft**; no merge, deploy, or SSH was performed for this fix.
- PR **#78** and its description were not edited.
- `npm audit` still reports **8** known advisories on the dependency tree (pre-existing; out of scope for this Smithy direct-dependency change).
- Resolved patch **4.14.2** is within `^4.12.1`; lockfile transitive versions were updated by `npm install`.