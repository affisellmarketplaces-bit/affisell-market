-- PAYOUT EXPOSURE — READ-ONLY diagnostic (owner-authorised run only). Writes nothing, transfers nothing, starts no job.
--
-- Run (unpooled URL: a pooler may reject startup options), every statement inside a READ ONLY transaction that is
-- rolled back, plus a server-side read-only session and a timeout:
--   PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=20000' \
--     psql "$DATABASE_URL_UNPOOLED" -X -v ON_ERROR_STOP=1 -f scripts/sql/readonly/payout-exposure.sql > payout-exposure.txt
--
-- Tables read: "TransferAttempt", "Order" (only the columns below). Nothing else.
-- Columns returned: ids (attempt, order), role, amount in cents, attempt count, dates, error CODE (never the message),
-- order status / settlement / delivery / eligibility dates. NOT returned: destination account, error messages,
-- buyer or seller identity, e-mail, address, Stripe ids.
-- "likely_eligible" approximates the release gate (lib/order-transfer-gating.ts decides for real).
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '20s';
-- Refuses to go on unless the transaction is really read-only (division by zero = stop, nothing read).
SELECT 1 / (current_setting('transaction_read_only') = 'on')::int AS read_only_confirmed;

-- 1. Exposure summary
WITH a AS (
  SELECT t."id", t."orderId", t."role", t."amountCents", t."attempts", t."status", t."errorCode", t."createdAt",
         row_number() OVER (PARTITION BY (t."status" = 'PENDING' AND t."attempts" < 3) ORDER BY t."createdAt", t."id") AS pos,
         (t."status" = 'PENDING' AND t."attempts" < 3) AS in_queue,
         COALESCE(t."errorCode" IN ('EXISTING_TRANSFERS_SEVERAL', 'EXISTING_TRANSFERS_UNLISTED', 'EXISTING_TRANSFER_REVERSED'), false) AS held,
         (lower(o."status") IN ('paid', 'shipped', 'delivered')
          AND o."paymentSettlementStatus"::text NOT IN ('REFUNDED', 'REFUND_PENDING_CLAWBACK', 'CANCELLED')
          AND (o."payoutEligibleAt" <= now() OR (o."deliveredAt" IS NOT NULL AND o."deliveryConfirmedAt" IS NOT NULL))) AS likely_eligible,
         GREATEST(t."createdAt", COALESCE(o."payoutEligibleAt", t."createdAt")) AS eligible_since
  FROM "TransferAttempt" t JOIN "Order" o ON o."id" = t."orderId"
  WHERE t."status" <> 'SUCCESS'
)
SELECT
  count(*) FILTER (WHERE in_queue)                                        AS pending_in_queue,
  count(*) FILTER (WHERE in_queue AND held)                               AS held_needs_person,
  count(*) FILTER (WHERE in_queue AND pos > 50)                           AS beyond_old_50_window,
  count(*) FILTER (WHERE in_queue AND NOT held AND likely_eligible)       AS eligible_waiting,
  sum("amountCents") FILTER (WHERE in_queue AND NOT held AND likely_eligible) AS eligible_waiting_cents,
  min(eligible_since) FILTER (WHERE in_queue AND NOT held AND likely_eligible) AS oldest_eligible_since,
  count(*) FILTER (WHERE in_queue AND NOT held AND likely_eligible AND eligible_since < now() - interval '72 hours') AS eligible_over_72h,
  count(*) FILTER (WHERE "status" = 'PENDING' AND "attempts" >= 3)        AS pending_out_of_retries,
  count(*) FILTER (WHERE "status" = 'FAILED')                             AS failed
FROM a;

-- 2. Same, by role
SELECT t."role"::text AS role, count(*) AS eligible_waiting, sum(t."amountCents") AS cents,
       min(GREATEST(t."createdAt", COALESCE(o."payoutEligibleAt", t."createdAt"))) AS oldest_eligible_since
FROM "TransferAttempt" t JOIN "Order" o ON o."id" = t."orderId"
WHERE t."status" = 'PENDING' AND t."attempts" < 3
  AND (t."errorCode" IS NULL OR t."errorCode" NOT IN ('EXISTING_TRANSFERS_SEVERAL', 'EXISTING_TRANSFERS_UNLISTED', 'EXISTING_TRANSFER_REVERSED'))
  AND lower(o."status") IN ('paid', 'shipped', 'delivered')
  AND o."paymentSettlementStatus"::text NOT IN ('REFUNDED', 'REFUND_PENDING_CLAWBACK', 'CANCELLED')
  AND (o."payoutEligibleAt" <= now() OR (o."deliveredAt" IS NOT NULL AND o."deliveryConfirmedAt" IS NOT NULL))
GROUP BY 1 ORDER BY 1;

-- 3. When did money last leave? (any rail that records a SUCCESS attempt)
SELECT max(t."lastAttemptAt") AS last_success_at, count(*) FILTER (WHERE t."lastAttemptAt" > now() - interval '7 days') AS successes_last_7d
FROM "TransferAttempt" t WHERE t."status" = 'SUCCESS';

-- 4. Detail: the 200 longest-waiting eligible legs (ids only)
SELECT t."id" AS attempt_id, t."orderId", t."role"::text AS role, t."amountCents", t."attempts", t."errorCode",
       t."createdAt", o."payoutEligibleAt", o."status" AS order_status, o."paymentSettlementStatus"::text AS settlement,
       GREATEST(t."createdAt", COALESCE(o."payoutEligibleAt", t."createdAt")) AS eligible_since
FROM "TransferAttempt" t JOIN "Order" o ON o."id" = t."orderId"
WHERE t."status" = 'PENDING' AND t."attempts" < 3
  AND (t."errorCode" IS NULL OR t."errorCode" NOT IN ('EXISTING_TRANSFERS_SEVERAL', 'EXISTING_TRANSFERS_UNLISTED', 'EXISTING_TRANSFER_REVERSED'))
  AND lower(o."status") IN ('paid', 'shipped', 'delivered')
  AND o."paymentSettlementStatus"::text NOT IN ('REFUNDED', 'REFUND_PENDING_CLAWBACK', 'CANCELLED')
  AND (o."payoutEligibleAt" <= now() OR (o."deliveredAt" IS NOT NULL AND o."deliveryConfirmedAt" IS NOT NULL))
ORDER BY eligible_since ASC LIMIT 200;

ROLLBACK;
