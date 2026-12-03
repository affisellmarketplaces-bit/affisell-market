-- READ-ONLY. Pending marketplace transfer attempts and the head-of-line blocking of the 15-min cron
-- (fixed by fix/transfers-head-of-line). Run by the owner, in a read-only session:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c 'SET default_transaction_read_only = on' -f scripts/sql/readonly/pending-transfers-starvation.sql
-- Output: ids, roles, amounts, dates and order STATES only — no personal data.
-- "beyond_cron_window" = the attempt sits after the 50 oldest pending ones, i.e. the old job NEVER looked at it.
-- "likely_eligible" is an APPROXIMATION of the release gate (lib/order-transfer-gating.ts decides for real):
-- order paid/shipped/delivered, not refunded / cancelled / disputed, and payoutEligibleAt reached (or delivered and
-- confirmed). A row both beyond the window and likely eligible = a payout probably delayed by the bug.
WITH pending AS (
  SELECT t."id", t."orderId", t."role", t."amountCents", t."attempts", t."createdAt", t."errorCode",
         row_number() OVER (ORDER BY t."createdAt", t."id") AS "queuePosition"
  FROM "TransferAttempt" t
  WHERE t."status" = 'PENDING' AND t."attempts" < 3
)
SELECT p."queuePosition", p."id" AS "attemptId", p."orderId", p."role", p."amountCents", p."attempts", p."createdAt",
       p."errorCode", o."status" AS "orderStatus", o."paymentSettlementStatus"::text AS "settlement",
       o."deliveredAt", o."deliveryConfirmedAt", o."payoutEligibleAt",
       (p."queuePosition" > 50) AS "beyond_cron_window",
       (lower(o."status") IN ('paid', 'shipped', 'delivered')
        AND o."paymentSettlementStatus"::text NOT IN ('REFUNDED', 'REFUND_PENDING_CLAWBACK', 'CANCELLED')
        AND (o."payoutEligibleAt" <= now() OR (o."deliveredAt" IS NOT NULL AND o."deliveryConfirmedAt" IS NOT NULL))
       ) AS "likely_eligible"
FROM pending p JOIN "Order" o ON o."id" = p."orderId"
ORDER BY p."queuePosition";

-- Summary
WITH pending AS (
  SELECT t.*, row_number() OVER (ORDER BY t."createdAt", t."id") AS pos FROM "TransferAttempt" t
  WHERE t."status" = 'PENDING' AND t."attempts" < 3
)
SELECT count(*) AS "pending_attempts",
       count(*) FILTER (WHERE pos > 50) AS "beyond_cron_window",
       sum("amountCents") FILTER (WHERE pos > 50) AS "cents_beyond_window",
       min("createdAt") AS "oldest_pending"
FROM pending;
