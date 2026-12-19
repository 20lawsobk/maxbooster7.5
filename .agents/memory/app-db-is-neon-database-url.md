---
name: Neon database selection and test isolation
description: The app prefers NEON_PRIMARY_URL over NEON_DATABASE_URL; confirm which secret targets the disposable Neon instance before full-app testing
---

# The app's real database is the selected Neon URL

The runtime resolves its database URL in this order:
`NEON_PRIMARY_URL`, then `NEON_DATABASE_URL`, then Replit's managed `DATABASE_URL`.
The selected URL is consumed by `server/db.ts`.

The owner confirmed `NEON_DATABASE_URL` points to the backup/test instance and
`NEON_PRIMARY_URL` points to the primary. The development launcher copies the
test URL into the higher-priority `NEON_PRIMARY_URL` setting for development
processes; production startup remains unchanged.

Replit's managed `DATABASE_URL` is a separate fallback database. Replit SQL tools and
the Publish schema diff target that managed database, not necessarily the Neon URL
selected by the application.

**Why:** the app can silently use a different database from the one inspected through
Replit's managed database tools, and the primary Neon URL wins over the fallback.
The owner has a separate backup/test Neon instance for safe development verification.

**How to apply — before full-app tests or database work:**

1. Keep development pointed at the confirmed `NEON_DATABASE_URL` backup/test instance.
2. Keep production pointed at `NEON_PRIMARY_URL`; do not change production secret routing.
3. Keep Replit's managed `DATABASE_URL` distinct from the app-selected Neon database.
4. Do not inspect or expose connection-string values in logs or chat.

