-- R1 (2026-11-30): exposure of the accounts whose passwords were published in this public repository.
-- READ-ONLY. Run it in a server-enforced read-only session, with an explicit URL (never a .env file):
--   PGOPTIONS='-c default_transaction_read_only=on' psql "$DATABASE_URL" -X -A -F ' | ' -f scripts/sql/r1-account-exposure-status.sql
-- It never prints a password hash, a token or a key: only booleans, counts, roles and dates.
-- Keep the output in docs/OPERATIONS-LOG-2026-11.md before AND after any lock (docs/ACCOUNT-ACCESS.md).

BEGIN TRANSACTION READ ONLY;

WITH targets(email) AS (
  VALUES
    ('affiliate-test@affisell.com'), ('gate-affiliate@affisell.com'), ('supplier-test@affisell.com'),
    ('gate-supplier@affisell.com'), ('privacy-test@affisell.com'), ('gate-customer@affisell.com'),
    ('gate-legacy@affisell.com'), ('admin@affisell.io'), ('supplier@affisell.io')
)
SELECT
  t.email,
  (u.id IS NOT NULL)                                                     AS "exists",
  u.role,
  (u.password IS NOT NULL)                                               AS "hasPassword",
  coalesce(u.password LIKE 'locked-%', false)                            AS "locked",
  to_char(u."createdAt", 'YYYY-MM-DD')                                   AS "created",
  -- Other ways in that a password lock alone does not close:
  (SELECT string_agg(DISTINCT a.provider, ',') FROM "Account" a WHERE a."userId" = u.id)       AS "oauthLinks",
  (SELECT count(*) FROM "PasswordResetToken" r WHERE r."userId" = u.id AND r."expiresAt" > now()) AS "liveResetTokens",
  (SELECT count(*) FROM "SupplierExtensionToken" s WHERE s."userId" = u.id AND s."revokedAt" IS NULL) AS "activeExtensionTokens",
  (SELECT max(s."lastUsedAt") FROM "SupplierExtensionToken" s WHERE s."userId" = u.id)          AS "extensionLastUsed",
  (SELECT count(*) FROM "AiConnectionKey" k WHERE k."userId" = u.id AND k."revokedAt" IS NULL)  AS "activeAiKeys",
  (SELECT max(k."lastUsedAt") FROM "AiConnectionKey" k WHERE k."userId" = u.id)                 AS "aiKeyLastUsed"
FROM targets t
LEFT JOIN "User" u ON lower(u.email) = t.email
ORDER BY t.email;

-- Locking the last open ADMIN loses administrator access: this number must stay >= 1 after any lock
-- (scripts/account-access.ts refuses otherwise). Emails are listed so the owner can confirm which one is nominative.
SELECT count(*) AS "openAdmins" FROM "User" WHERE role = 'ADMIN' AND (password IS NULL OR password NOT LIKE 'locked-%');
SELECT lower(email) AS "openAdminEmail", (password IS NOT NULL) AS "hasPassword"
FROM "User" WHERE role = 'ADMIN' AND (password IS NULL OR password NOT LIKE 'locked-%') ORDER BY 1;

ROLLBACK;
