/**
 * SQL of the durable webhook inbox — PURE builders returning `{ sql, params }`. The server functions
 * (`inbox.server.ts`) and the real-PostgreSQL proofs (`scripts/sql/test-inbox-outbox.ts`) run the SAME text.
 *
 * Guarantees (proved on PostgreSQL 16 by the harness, two and three concurrent sessions):
 *  - one row per (provider, eventKey) — UNIQUE index, survives restarts;
 *  - claim = ONE statement (INSERT … ON CONFLICT DO UPDATE … WHERE): two workers can never both hold a live lease;
 *  - an expired lease can be taken over, and every claim gets a NEW fencing token: a worker whose lease expired can no
 *    longer complete or fail the event (its UPDATE matches 0 rows → its business transaction rolls back);
 *  - `done` is written in the business transaction (`completeSql` FIRST: it takes the row lock, so a would-be
 *    taker blocks until commit / rollback and then sees `done` or a free event);
 *  - `failed` is claimable again (the provider's retry, or the recovery job).
 */

export type BuiltSql = { sql: string; params: unknown[] }

export const INBOX_DEFAULT_LEASE_MS = 60_000

export function claimSql(input: {
  provider: string
  eventKey: string
  leaseMs?: number
  resourceKey?: string | null
  sourceVersion?: string | null
  payload?: unknown
  payloadSha256?: string | null
}): BuiltSql {
  return {
    sql: `INSERT INTO "WebhookInbox" ("provider", "eventKey", "leaseUntil", "resourceKey", "sourceVersion", "payload", "payloadSha256")
VALUES ($1, $2, now() + ($3::int * interval '1 millisecond'), $4, $5, $6::jsonb, $7)
ON CONFLICT ("provider", "eventKey") DO UPDATE SET
  "status" = 'processing',
  "attempts" = "WebhookInbox"."attempts" + 1,
  "leaseToken" = gen_random_uuid(),
  "leaseUntil" = EXCLUDED."leaseUntil",
  "lastAttemptAt" = now(),
  "payload" = COALESCE("WebhookInbox"."payload", EXCLUDED."payload")
WHERE "WebhookInbox"."status" = 'failed'
   OR ("WebhookInbox"."status" = 'processing' AND "WebhookInbox"."leaseUntil" < now())
RETURNING "id"::text AS "id", "leaseToken"::text AS "token", "attempts"`,
    params: [
      input.provider,
      input.eventKey,
      Math.max(1_000, Math.floor(input.leaseMs ?? INBOX_DEFAULT_LEASE_MS)),
      input.resourceKey ?? null,
      input.sourceVersion ?? null,
      input.payload === undefined ? null : JSON.stringify(input.payload),
      input.payloadSha256 ?? null,
    ],
  }
}

/** Why a claim was not granted (read right after a claim that returned no row). */
export function claimStateSql(provider: string, eventKey: string): BuiltSql {
  return {
    sql: `SELECT "status", "outcome", "leaseUntil" > now() AS "leaseLive", "attempts" FROM "WebhookInbox" WHERE "provider" = $1 AND "eventKey" = $2`,
    params: [provider, eventKey],
  }
}

/** Fenced: only the CURRENT lease holder can mark done. Call it FIRST inside the business transaction. */
export function completeSql(id: string, token: string, outcome: string): BuiltSql {
  return {
    sql: `UPDATE "WebhookInbox" SET "status" = 'done', "doneAt" = now(), "outcome" = $3, "payload" = NULL, "lastErrorCode" = NULL
WHERE "id" = $1::uuid AND "leaseToken" = $2::uuid AND "status" = 'processing'`,
    params: [id, token, outcome.slice(0, 60)],
  }
}

/** Fenced failure: the event becomes claimable again (provider retry / recovery job). `code` never carries PII. */
export function failSql(id: string, token: string, code: string): BuiltSql {
  return {
    sql: `UPDATE "WebhookInbox" SET "status" = 'failed', "lastErrorCode" = $3
WHERE "id" = $1::uuid AND "leaseToken" = $2::uuid AND "status" = 'processing'`,
    params: [id, token, sanitizeErrorCode(code)],
  }
}

/**
 * Ordering per resource, atomic: applied only if strictly NEWER than the last applied version of the same kind.
 * Equal → not applied (already seen state). A different kind for the same resource → not applied (never compare a
 * timestamp with a sequence). Returns one row when applied.
 */
export function advanceVersionSql(provider: string, resourceKey: string, kind: string, version: string): BuiltSql {
  return {
    sql: `INSERT INTO "WebhookResourceVersion" ("provider", "resourceKey", "versionKind", "version") VALUES ($1, $2, $3, $4::numeric)
ON CONFLICT ("provider", "resourceKey") DO UPDATE SET "version" = EXCLUDED."version", "updatedAt" = now()
WHERE "WebhookResourceVersion"."versionKind" = EXCLUDED."versionKind" AND "WebhookResourceVersion"."version" < EXCLUDED."version"
RETURNING 1 AS "applied"`,
    params: [provider, resourceKey, kind, version],
  }
}

/** Events a worker took and never finished (crash, timeout): lease expired while `processing`, or `failed`. */
export function stuckSql(limit: number): BuiltSql {
  return {
    sql: `SELECT "id"::text AS "id", "provider", "eventKey", "status", "attempts", "lastErrorCode", ("payload" IS NOT NULL) AS "hasPayload",
  EXTRACT(EPOCH FROM (now() - "receivedAt"))::int AS "ageSec"
FROM "WebhookInbox"
WHERE ("status" = 'processing' AND "leaseUntil" < now()) OR "status" = 'failed'
ORDER BY "receivedAt" LIMIT $1`,
    params: [Math.min(500, Math.max(1, Math.floor(limit)))],
  }
}

/**
 * Retention of the OPERATIONAL inbox only (deduplication window). `done` rows: after the provider's retry window
 * (default 30 days, > Shopify 48 h / Stripe 3 days). `failed` / stuck rows are NEVER purged here: a person or the
 * recovery job must look at them. This is not a business or financial retention policy.
 */
export function purgeDoneSql(olderThanDays: number): BuiltSql {
  return {
    sql: `DELETE FROM "WebhookInbox" WHERE "status" = 'done' AND "doneAt" < now() - ($1::int * interval '1 day')`,
    params: [Math.max(3, Math.floor(olderThanDays))],
  }
}

export function inboxHealthSql(): BuiltSql {
  return {
    sql: `SELECT
  count(*) FILTER (WHERE "status" = 'processing' AND "leaseUntil" < now())::int AS "stuck",
  count(*) FILTER (WHERE "status" = 'failed')::int AS "failed",
  count(*) FILTER (WHERE "status" = 'processing' AND "leaseUntil" >= now())::int AS "inFlight",
  COALESCE(EXTRACT(EPOCH FROM (now() - min("receivedAt") FILTER (WHERE "status" <> 'done')))::int, 0) AS "oldestOpenSec",
  COALESCE(max("attempts") FILTER (WHERE "status" <> 'done'), 0)::int AS "maxAttemptsOpen"
FROM "WebhookInbox"`,
    params: [],
  }
}

/** Error codes are stored and logged; keep them to a short token (no e-mail, URL, id or free text). */
export function sanitizeErrorCode(code: string): string {
  const t = String(code ?? "").trim().slice(0, 120)
  if (!t || /@|https?:\/\/|\s/.test(t) || /\d{5,}/.test(t)) return "error_redacted"
  return t
}
