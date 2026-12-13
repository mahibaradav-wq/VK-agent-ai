# Direct `@smithy/node-http-handler` dependency fix — QA report

**Repository:** `mahibaradav-wq/VK-agent-ai`  
**Branch:** `fix/direct-smithy-http-handler-dependency` (created from `qa/project-specific-watch-brand-20261205`)  
**Related PR:** #78 (source branch not modified)

## Git state

| | SHA / note |
|---|------------|
| Base (branch point) | `43f0e055b97dea84b0bdffa99185187cddda9847` |
| HEAD after work | `43f0e055b97dea84b0bdffa99185187cddda9847` (no commit per task constraints) |
| Working tree | Uncommitted changes in `package.json`, `package-lock.json` only |

## Changed files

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

## Limitations and notes

- **No commit, push, merge, or PR** created in this task — changes exist only on branch `fix/direct-smithy-http-handler-dependency`.
- PR **#78** and its description were not edited.
- `npm audit` still reports 8 known advisories on the tree (pre-existing; not in scope).
- Resolved patch **4.14.2** is within `^4.12.1`; lockfile pins transitive versions updated by `npm install`.

## Suggested next step (user)

Commit and push `fix/direct-smithy-http-handler-dependency`, then open a small PR targeting `qa/project-specific-watch-brand-20261205` or `main` per release process.