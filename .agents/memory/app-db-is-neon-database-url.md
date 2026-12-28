---
name: Neon database selection and test isolation
description: The app prefers NEON_PRIMARY_URL over NEON_DATABASE_URL; confirm which secret targets the disposable Neon instance before full-app testing
---

# The app's database is the selected Neon URL

The runtime resolves its database URL in this order:
`NEON_PRIMARY_URL`, then `NEON_DATABASE_URL`, then Replit's managed `DATABASE_URL`.
The selected URL is consumed by `server/db.ts`.

For `npm run dev`, `scripts/start-neon-dev.mjs` loads the linked Neon branch's
`DATABASE_URL` from `.env.local` (or `.env`) and passes it as the development
database target. It does not modify Replit Secrets. Production startup continues
to use its existing environment-based database selection.

Replit's managed `DATABASE_URL` is a separate fallback database. Replit SQL tools and
the Publish schema diff target that managed database, not necessarily the Neon URL
selected by the application.

**Why:** the app can silently use a different database from the one inspected through
Replit's managed database tools, and the primary Neon URL wins over the fallback.
The linked development branch must be selected explicitly without changing
production Secrets.

**How to apply — before full-app tests or database work:**

1. Keep development pointed at the linked Neon branch through `.env.local` or `.env`.
2. Keep production on its existing `NEON_PRIMARY_URL`; do not change production secret routing.
3. Keep Replit's managed `DATABASE_URL` distinct from the app-selected Neon database.
4. Do not inspect or expose connection-string values in logs or chat.

