-- R1 — same report as r1-account-exposure-status.sql, as ONE read-only SELECT for a web SQL editor (Neon Console):
-- an editor that shows only the last result still shows everything, and a SELECT cannot write.
-- No password hash, token or key is ever printed: only booleans, counts, roles, providers and dates.
WITH targets(email) AS (
  VALUES
    ('affiliate-test@affisell.com'), ('gate-affiliate@affisell.com'), ('supplier-test@affisell.com'),
    ('gate-supplier@affisell.com'), ('privacy-test@affisell.com'), ('gate-customer@affisell.com'),
    ('gate-legacy@affisell.com'), ('admin@affisell.io'), ('supplier@affisell.io')
),
open_admins AS (
  SELECT count(*) AS n,
         string_agg(lower(email) || CASE WHEN password IS NULL THEN ' (no password)' ELSE '' END, ', ' ORDER BY lower(email)) AS emails
  FROM "User" WHERE role = 'ADMIN' AND (password IS NULL OR password NOT LIKE 'locked-%')
)
SELECT
  t.email,
  (u.id IS NOT NULL)                                                         AS "exists",
  u.role,
  (u.password IS NOT NULL)                                                   AS "hasPassword",
  coalesce(u.password LIKE 'locked-%', false)                                AS "locked",
  to_char(u."createdAt", 'YYYY-MM-DD')                                       AS "created",
  (SELECT string_agg(DISTINCT a.provider, ',') FROM "Account" a WHERE a."userId" = u.id)            AS "oauthLinks",
  (SELECT count(*) FROM "PasswordResetToken" r WHERE r."userId" = u.id AND r."expiresAt" > now())   AS "liveResetTokens",
  (SELECT count(*) FROM "SupplierExtensionToken" s WHERE s."userId" = u.id AND s."revokedAt" IS NULL) AS "activeExtensionTokens",
  (SELECT max(s."lastUsedAt") FROM "SupplierExtensionToken" s WHERE s."userId" = u.id)              AS "extensionLastUsed",
  (SELECT count(*) FROM "AiConnectionKey" k WHERE k."userId" = u.id AND k."revokedAt" IS NULL)      AS "activeAiKeys",
  (SELECT max(k."lastUsedAt") FROM "AiConnectionKey" k WHERE k."userId" = u.id)                     AS "aiKeyLastUsed",
  oa.n                                                                       AS "openAdmins",
  oa.emails                                                                  AS "openAdminEmails"
FROM targets t
LEFT JOIN "User" u ON lower(u.email) = t.email
CROSS JOIN open_admins oa
ORDER BY t.email;
