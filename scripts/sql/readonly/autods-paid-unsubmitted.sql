-- READ-ONLY inventory: paid marketplace orders of AutoDS products that AutoDS has NOT (provably) bought.
-- Session B, 02/12/2026 — to run BEFORE opening the `autods` channel, and once right after deploying #76.
-- NOT run on production by Claude. To run it: read-only session only, e.g.
--   psql "<url>" -v ON_ERROR_STOP=1 -c "SET default_transaction_read_only = on" -f scripts/sql/readonly/autods-paid-unsubmitted.sql
-- Needs the SupplierPurchaseClaim table (migration 20261127120000). Without it, remove the LEFT JOIN and the c.* columns.
-- Rule mirrored from the code (keep in sync): status 'paid' (exact, as submitPaidOrderToAutoDS requires), settlement not
-- closed (A's isOrderClosedForPayout), AutoDS product (resolveAutoDsProductId), physical, no AutoDS id stored.
SELECT
  o."id"                                      AS order_id,
  o."createdAt"                               AS created_at,
  round(extract(epoch FROM (now() - o."createdAt")) / 3600.0, 1) AS age_hours,
  o."status"                                  AS order_status,
  o."paymentSettlementStatus"::text           AS settlement,
  o."fulfillmentStatus"::text                 AS fulfillment_status,
  o."autodsStatus"                            AS autods_status,
  CASE
    WHEN o."autodsStatus" IS NULL        THEN 'never_submitted'
    WHEN o."autodsStatus" = 'PENDING'    THEN 'in_flight_or_placed_without_id'
    WHEN o."autodsStatus" = 'UNCERTAIN'  THEN 'uncertain'
    WHEN o."autodsStatus" = 'FAILED'     THEN 'refused_by_autods'
    ELSE 'other:' || o."autodsStatus"
  END                                         AS bucket,
  c."status"                                  AS claim_status,
  c."supplierOrderId"                         AS claim_supplier_order_id,
  left(c."error", 120)                        AS claim_error,
  c."updatedAt"                               AS claim_updated_at,
  o."productId"                               AS product_id,
  p."sourceProductId"                         AS autods_source_product_id,
  o."quantity"                                AS quantity,
  o."sellingPriceCents"                       AS selling_price_cents
FROM "Order" o
JOIN "Product" p ON p."id" = o."productId"
LEFT JOIN "SupplierPurchaseClaim" c ON c."id" = 'order:' || o."id"
WHERE lower(btrim(o."status")) = 'paid'
  AND o."paymentSettlementStatus"::text NOT IN ('REFUNDED', 'REFUND_PENDING_CLAWBACK', 'CANCELLED')
  AND o."autodsOrderId" IS NULL
  AND (o."listingKindSnapshot" IS NULL OR o."listingKindSnapshot" = 'PHYSICAL')
  AND p."sourceProductId" IS NOT NULL AND btrim(p."sourceProductId") <> ''
  AND lower(btrim(coalesce(p."importSource", ''))) = 'autods'
ORDER BY bucket, o."createdAt";
