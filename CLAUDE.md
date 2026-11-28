# CLAUDE.md

Non-obvious gotchas for this project only — not a file-structure or tech-stack summary (Claude reads the repo for that).

## Postgres: pg15/pg16 port conflict
Both `postgresql@15` and `postgresql@16` are installed via brew and both try to bind port 5432 — only one wins. If pg15 wins (e.g. after a reboot), pg16 crash-loops silently and `prisma migrate status` fails with `P1003 "Database does not exist"` even though `DATABASE_URL` is correct.
Check: `brew services list | grep postgres` — pg16 should show `started`, pg15 should show `none`/stopped.
Fix: `brew services stop postgresql@15 && brew services start postgresql@16`.
The `happybusride` DB lives only in the pg16 data dir.

## Prisma CLI env loading
`prisma.config.ts` requires `import "dotenv/config";` at the top for the Prisma CLI (`migrate`, `db push`, etc.) to pick up `.env` automatically. Without it, every `npx prisma ...` command fails with `P1012 "Environment variable not found: DATABASE_URL"` unless you prefix the command with `DATABASE_URL=...`.
Schema's `datasource db` block still needs `url = env("DATABASE_URL")` — do not remove it (causes `P1012 "Argument url is missing"`).
Runtime (`src/lib/prisma.ts`) uses plain `PrismaClient` with a `datasources.db.url` override — there is no `@prisma/adapter-pg` dependency, despite what it might look like.
Currently on Prisma 6.19.2 (an update to 7.9.1 exists but is not applied).

## Timezone handling
All schedule times are IST. Always use `parseISTDateTime()` for `datetime-local` string inputs — never a bare `new Date(...)`, which assumes the server's local timezone and silently produces wrong trip times.

## Route groups
Never create `app/(passenger)/page.tsx` — it conflicts with the landing page at `app/page.tsx`.

## MSG91 OTP
Integration is committed but on hold — no MSG91 credentials yet. Falls back to `OTP_DEV_CODE`. Env plumbing goes through `amplify.yml` only, not `next.config.ts`.

## Deploys (3-environment model)
- `develop` → Dev, auto-deploy on push.
- `main` → Staging, auto-deploy on push.
- `prod` → Production, deploy ONLY via the `/deploy-prod` skill — never push to `prod` directly. Amplify auto-build is OFF for that branch; a manual "Redeploy this version" in Console (or `aws amplify start-job`) is the actual deploy trigger even after the push lands.
- One RDS instance (us-east-2), three databases: `happybusride_dev` / `happybusride_staging` / `happybusride_prod`, each with its own DB user. Amplify Console env vars (same names, scoped per-branch) carry the right `DATABASE_URL` per branch — `amplify.yml` itself needs no per-env branching.
- `npm run seed` refuses to run unless `DATABASE_URL` matches dev or staging; use `SEED_FORCE=1` to override deliberately.
- Amplify's build env is always `NODE_ENV=production` regardless of logical environment, so `.env.production.local` is the correct filename on all three branches — not a bug.

## Demo credentials (dev only)
- Passenger: phone `9999900001`, OTP `123456`
- Operator: `operator@demo.com` / `Demo1234!`
- Driver: `driver@demo.com` / `Demo1234!`
- Admin: `admin@demo.com` / `Admin1234!`

## Before claiming a feature is missing
A prior audit or subagent report only covers the scope it was given — "not mentioned in that audit" is not the same as "doesn't exist." Check `docs/FEATURES.md` first, then grep the actual code (`src/app/api/`, `src/lib/`) before asserting something is absent or unimplemented. If you find something `docs/FEATURES.md` doesn't mention, update it.

## docs/FEATURES.md is updated manually, periodically — not automatically per change
No hook or same-turn rule keeps this file in sync; it's reviewed and updated by hand on a periodic cadence (the user drives when). Don't treat every feature change as requiring an immediate edit here. When a review does happen (asked for explicitly, or Claude notices the doc has drifted enough to be misleading), update it two ways:
- **Added**: add a bullet under the right section (feature + file path + anything notable, same style as the rest of the doc).
- **Updated** (behavior changed, not just refactored): edit the existing bullet to match, and append a dated line under `## Changelog` describing what changed and why.
- **Deleted**: remove the bullet, and append a dated `## Changelog` line naming what was removed.
This is how the doc stays scannable for "what changed and when" instead of just "what exists now" — don't skip the changelog entry even if the inventory bullet itself seems like enough.

## Misc
- Zod v4: use `err.issues[0].message`, not `err.errors[0].message`.
- `Decimal` import in fare-related code: `import type { Prisma } from "@prisma/client"; type Decimal = Prisma.Decimal;`
