#!/usr/bin/env bash
# Runs scripts/sql/readonly/autods-paid-unsubmitted.sql on a THROWAWAY local database with seeded edge cases and checks
# which orders it lists, in which bucket. Local PostgreSQL only (PGHOST socket dir / localhost).
set -euo pipefail
case "${PGHOST:-}" in /*|localhost|127.0.0.1) ;; *) echo "refused: local PGHOST only"; exit 2;; esac
DB="aduns_$RANDOM$RANDOM"
psql -qAtX -d postgres -c "CREATE DATABASE $DB" >/dev/null
trap 'psql -qAtX -d postgres -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null' EXIT
q() { psql -qAtX -v ON_ERROR_STOP=1 -d "$DB" -c "$1"; }
q 'CREATE TABLE "Product" ("id" text PRIMARY KEY, "importSource" text, "sourceProductId" text)'
q 'CREATE TABLE "Order" ("id" text PRIMARY KEY, "createdAt" timestamp NOT NULL DEFAULT now(), "status" text NOT NULL,
   "paymentSettlementStatus" text NOT NULL, "fulfillmentStatus" text, "autodsStatus" text, "autodsOrderId" text,
   "listingKindSnapshot" text, "productId" text NOT NULL, "quantity" int NOT NULL DEFAULT 1, "sellingPriceCents" int NOT NULL DEFAULT 1000)'
q "$(sed -n '/^CREATE TABLE/,/^CREATE INDEX/p' prisma/migrations/20261127120000_supplier_purchase_claim/migration.sql | sed '$d')"
q "INSERT INTO \"Product\" VALUES ('p_ads','autods','SRC1'), ('p_ads_case',' AutoDS ','SRC2'), ('p_nosrc','autods',NULL), ('p_ae','aliexpress','X')"
q "INSERT INTO \"Order\" (\"id\",\"status\",\"paymentSettlementStatus\",\"autodsStatus\",\"autodsOrderId\",\"listingKindSnapshot\",\"productId\") VALUES
 ('o_new','paid','PAID',NULL,NULL,NULL,'p_ads'),
 ('o_pending','paid','PAID','PENDING',NULL,'PHYSICAL','p_ads'),
 ('o_unc','Paid','PAID','UNCERTAIN',NULL,NULL,'p_ads_case'),
 ('o_failed','paid','PAID','FAILED',NULL,NULL,'p_ads'),
 ('o_done','paid','PAID','PROCESSING','ADS-1',NULL,'p_ads'),
 ('o_refunded','refunded','REFUNDED',NULL,NULL,NULL,'p_ads'),
 ('o_paid_but_refund_pending','paid','REFUND_PENDING_CLAWBACK',NULL,NULL,NULL,'p_ads'),
 ('o_shipped','shipped','PAID',NULL,NULL,NULL,'p_ads'),
 ('o_digital','paid','PAID',NULL,NULL,'DIGITAL','p_ads'),
 ('o_nosrc','paid','PAID',NULL,NULL,NULL,'p_nosrc'),
 ('o_ae','paid','PAID',NULL,NULL,NULL,'p_ae'),
 ('o_unpaid','pending_payment','PENDING',NULL,NULL,NULL,'p_ads')"
q "INSERT INTO \"SupplierPurchaseClaim\" (\"id\",\"channel\",\"path\",\"status\",\"error\") VALUES ('order:o_unc','autods','t','uncertain','autods_http_408')"
got=$(psql -qAtX -v ON_ERROR_STOP=1 -d "$DB" -c "SET default_transaction_read_only = on" -f scripts/sql/readonly/autods-paid-unsubmitted.sql | awk -F'|' '{print $1"="$8"/"$9}' | sort | tr '\n' ' ')
want="o_failed=refused_by_autods/ o_new=never_submitted/ o_pending=in_flight_or_placed_without_id/ o_unc=uncertain/uncertain "
fail=0
if [ "$got" = "$want" ]; then echo "PASS  listed exactly: $got"; else echo "FAIL  got [$got] want [$want]"; fail=1; fi
for o in o_done o_refunded o_paid_but_refund_pending o_shipped o_digital o_nosrc o_ae o_unpaid; do
  case "$got" in *"$o="*) echo "FAIL  $o must be excluded"; fail=1;; *) echo "PASS  $o excluded";; esac
done
# read-only session: a write inside it must fail
if psql -qAtX -d "$DB" -c "SET default_transaction_read_only = on" -c "DELETE FROM \"Product\"" >/dev/null 2>&1; then echo "FAIL  read-only session accepted a write"; fail=1; else echo "PASS  read-only session refuses writes"; fi
[ $fail = 0 ] && echo "ALL CHECKS PASSED" || { echo "FAILED"; exit 1; }
