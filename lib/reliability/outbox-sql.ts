/**
 * SQL of the transactional outbox — PURE builders (`{ sql, params }`), executed as-is by `outbox.server.ts` and by the
 * real-PostgreSQL proofs (`scripts/sql/test-inbox-outbox.ts`).
 *
 * What it guarantees — and what it does NOT:
 *  - DURABLE: the row is inserted in the business transaction; a rollback leaves no row, a commit always leaves one.
 *  - DEDUPLICATED at decision time: `dedupeKey` UNIQUE (e.g. `order_shipped:<orderId>`) — deciding twice is a no-op.
 *  - AT LEAST ONCE delivery: workers claim with `FOR UPDATE SKIP LOCKED` (concurrent workers never take the same row);
 *    a worker that dies after the provider ACCEPTED the message but before `sent` is recorded leaves a `sending` row
 *    whose lease expires — it is sent AGAIN. The outbox row id is passed to the provider as idempotency key; whether
 *    that suppresses the duplicate depends on the provider (an e-mail provider without idempotency → possible
 *    duplicate). NOT exactly-once.
 *  - BOUNDED: exponential backoff, `maxAttempts` (default 8), then `dead` (+ ops alert) — never retried forever,
 *    never dropped silently.
 *  - FENCED: `sent` / `failed` are only recorded by the current lease holder.
 */
import { sanitizeErrorCode, type BuiltSql } from "@/lib/reliability/inbox-sql"

export const OUTBOX_DEFAULT_LEASE_MS = 120_000
export const OUTBOX_BACKOFF = { baseMs: 30_000, capMs: 6 * 60 * 60_000 } as const

export function enqueueSql(input: {
  kind: string
  dedupeKey: string
  payload: unknown
  templateVersion?: string | null
  maxAttempts?: number
  notBefore?: Date | null
}): BuiltSql {
  return {
    sql: `INSERT INTO "Outbox" ("kind", "dedupeKey", "payload", "templateVersion", "maxAttempts", "nextAttemptAt")
VALUES ($1, $2, $3::jsonb, $4, $5, COALESCE($6::timestamptz, now()))
ON CONFLICT ("dedupeKey") DO NOTHING
RETURNING "id"::text AS "id"`,
    params: [
      input.kind,
      input.dedupeKey,
      JSON.stringify(input.payload ?? {}),
      input.templateVersion ?? null,
      Math.min(50, Math.max(1, Math.floor(input.maxAttempts ?? 8))),
      input.notBefore ? input.notBefore.toISOString() : null,
    ],
  }
}

/**
 * Claim up to `limit` due rows: pending and due, or `sending` whose lease expired (the worker died). SKIP LOCKED: a row
 * another worker is claiming right now is skipped, not waited for and not taken twice. A row that already used all its
 * attempts is not claimed (see `exhaustExpiredSql`).
 */
export function claimDueSql(limit: number, leaseMs = OUTBOX_DEFAULT_LEASE_MS): BuiltSql {
  return {
    sql: `UPDATE "Outbox" AS o SET "status" = 'sending', "leaseToken" = gen_random_uuid(),
  "leaseUntil" = now() + ($2::int * interval '1 millisecond'), "attempts" = o."attempts" + 1
FROM (
  SELECT "id" FROM "Outbox"
  WHERE "attempts" < "maxAttempts"
    AND (("status" = 'pending' AND "nextAttemptAt" <= now()) OR ("status" = 'sending' AND "leaseUntil" < now()))
  ORDER BY "nextAttemptAt", "createdAt"
  FOR UPDATE SKIP LOCKED
  LIMIT $1
) AS due
WHERE o."id" = due."id"
RETURNING o."id"::text AS "id", o."kind", o."dedupeKey", o."payload", o."templateVersion", o."attempts", o."maxAttempts",
  o."leaseToken"::text AS "token"`,
    params: [Math.min(100, Math.max(1, Math.floor(limit))), Math.max(1_000, Math.floor(leaseMs))],
  }
}

export function markSentSql(id: string, token: string, providerMessageId: string | null): BuiltSql {
  return {
    sql: `UPDATE "Outbox" SET "status" = 'sent', "sentAt" = now(), "providerMessageId" = $3, "lastErrorCode" = NULL, "leaseToken" = NULL, "leaseUntil" = NULL
WHERE "id" = $1::uuid AND "leaseToken" = $2::uuid AND "status" = 'sending'`,
    params: [id, token, providerMessageId ? providerMessageId.slice(0, 200) : null],
  }
}

/** Failure: back to `pending` with exponential backoff, or `dead` when the attempts are used up. */
export function markFailedSql(id: string, token: string, code: string, backoff = OUTBOX_BACKOFF): BuiltSql {
  return {
    sql: `UPDATE "Outbox" SET
  "status" = CASE WHEN "attempts" >= "maxAttempts" THEN 'dead' ELSE 'pending' END,
  "deadAt" = CASE WHEN "attempts" >= "maxAttempts" THEN now() ELSE NULL END,
  "nextAttemptAt" = now() + (LEAST($4::bigint, $5::bigint * power(2, GREATEST("attempts" - 1, 0))::bigint) * interval '1 millisecond'),
  "lastErrorCode" = $3, "leaseToken" = NULL, "leaseUntil" = NULL
WHERE "id" = $1::uuid AND "leaseToken" = $2::uuid AND "status" = 'sending'
RETURNING "status"`,
    params: [id, token, sanitizeErrorCode(code), backoff.capMs, backoff.baseMs],
  }
}

/** A `sending` row whose lease expired on its LAST attempt: nobody will claim it again → `dead` (alerted). */
export function exhaustExpiredSql(): BuiltSql {
  return {
    sql: `UPDATE "Outbox" SET "status" = 'dead', "deadAt" = now(), "lastErrorCode" = COALESCE("lastErrorCode", 'lease_expired_last_attempt'),
  "leaseToken" = NULL, "leaseUntil" = NULL
WHERE "status" = 'sending' AND "leaseUntil" < now() AND "attempts" >= "maxAttempts"`,
    params: [],
  }
}

export function outboxHealthSql(): BuiltSql {
  return {
    sql: `SELECT
  count(*) FILTER (WHERE "status" = 'pending' AND "nextAttemptAt" <= now())::int AS "due",
  count(*) FILTER (WHERE "status" = 'sending' AND "leaseUntil" < now())::int AS "stuckSending",
  count(*) FILTER (WHERE "status" = 'dead')::int AS "dead",
  count(*) FILTER (WHERE "status" = 'pending' AND "attempts" > 0)::int AS "retrying",
  COALESCE(EXTRACT(EPOCH FROM (now() - min("createdAt") FILTER (WHERE "status" IN ('pending', 'sending'))))::int, 0) AS "oldestUnsentSec"
FROM "Outbox"`,
    params: [],
  }
}
