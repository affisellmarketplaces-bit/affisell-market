#!/usr/bin/env bash
# Proof of scripts/sql/readonly/payout-exposure.sql on a THROWAWAY local database (full schema, run by
# run-all-harnesses.mjs with PGDATABASE set). Seeds 55 held legs + 3 eligible legs behind them + 1 refunded order +
# 1 leg out of retries + 1 paid leg, then checks every count, and that the report cannot write.
set -euo pipefail
[[ "${PGHOST:-}" =~ ^(/|localhost$|127\.0\.0\.1$) ]] || { echo "refused: local PostgreSQL only"; exit 2; }
P=(psql -XAtq -v ON_ERROR_STOP=1)
"${P[@]}" <<'SQL'
ALTER TABLE "Order" DISABLE TRIGGER ALL; ALTER TABLE "TransferAttempt" DISABLE TRIGGER ALL;
CREATE FUNCTION pg_temp.mk(oid text, st text, settle text, elig timestamptz) RETURNS void LANGUAGE sql AS $$
INSERT INTO "Order"("id","affiliateId","affiliatePayoutCents","affiliateProductId","basePriceCents","commissionCents","customerEmail","marginCents","productId","sellingPriceCents","shippingAddress","stripeSessionId","supplierId","updatedAt","status","paymentSettlementStatus","payoutEligibleAt")
VALUES (oid,'a',0,'ap',0,0,'x@x',0,'p',0,'{}',oid,'s',now(),st,settle::"OrderPaymentSettlementStatus",elig) $$;
SELECT pg_temp.mk('h'||g,'paid','PAID',now()-interval '20 days') FROM generate_series(1,55) g;
INSERT INTO "TransferAttempt"("id","orderId","role","amountCents","destination","status","errorCode","attempts","createdAt")
SELECT 't_h'||g,'h'||g,'SUPPLIER',1000,'acct','PENDING','EXISTING_TRANSFERS_SEVERAL',1,now()-interval '10 days'+g*interval '1 min' FROM generate_series(1,55) g;
SELECT pg_temp.mk('e'||g,'shipped','PAID',now()-interval '5 days') FROM generate_series(1,3) g;
INSERT INTO "TransferAttempt"("id","orderId","role","amountCents","destination","status","attempts","createdAt")
SELECT 't_e'||g,'e'||g,'AFFILIATE',2500,'acct','PENDING',0,now()-interval '6 days' FROM generate_series(1,3) g;
SELECT pg_temp.mk('r1','refunded','REFUNDED',now()-interval '5 days');
INSERT INTO "TransferAttempt"("id","orderId","role","amountCents","destination","status","attempts","createdAt") VALUES ('t_r1','r1','SUPPLIER',500,'acct','PENDING',0,now()-interval '1 day');
SELECT pg_temp.mk('x1','paid','PAID',now()-interval '5 days');
INSERT INTO "TransferAttempt"("id","orderId","role","amountCents","destination","status","errorCode","attempts","createdAt") VALUES ('t_x1','x1','SUPPLIER',700,'acct','PENDING','STRIPE_ERR',3,now()-interval '2 day');
SELECT pg_temp.mk('s1','delivered','PAID',now()-interval '9 days');
INSERT INTO "TransferAttempt"("id","orderId","role","amountCents","destination","status","stripeTransferId","attempts","lastAttemptAt","createdAt") VALUES ('t_s1','s1','SUPPLIER',900,'acct','SUCCESS','tr_1',1,now()-interval '3 days',now()-interval '4 day');
SQL
out=$(PGOPTIONS='-c default_transaction_read_only=on' psql -XA -F'|' -v ON_ERROR_STOP=1 -f scripts/sql/readonly/payout-exposure.sql)
summary=$(echo "$out" | grep -A1 '^pending_in_queue' | tail -1)
IFS='|' read -r inq held beyond elig cents oldest over72 outret failed <<<"$summary"
fail=0
check() { if [[ "$2" == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1: got '$2' want '$3'"; fail=1; fi; }
check "pending in queue (held + eligible + refunded)" "$inq" 59
check "held legs need a person" "$held" 55
check "legs beyond the old 50-row window" "$beyond" 9
check "eligible legs waiting (refunded and held excluded)" "$elig" 3
check "eligible cents" "$cents" 7500
check "eligible over 72 h" "$over72" 3
check "pending out of retries" "$outret" 1
echo "$out" | grep -q '^AFFILIATE|3|7500|' && echo "ok   by role" || { echo "FAIL by role"; fail=1; }
echo "$out" | grep -q '^ROLLBACK' && echo "ok   ends with ROLLBACK" || { echo "FAIL no ROLLBACK"; fail=1; }
before=$(psql -XAtq -c 'SELECT count(*) FROM "TransferAttempt"')
# the report's session refuses any write
if PGOPTIONS='-c default_transaction_read_only=on' psql -XAtq -c 'DELETE FROM "TransferAttempt"' 2>/dev/null; then echo "FAIL write accepted"; fail=1; else echo "ok   read-only session refuses writes"; fi
check "nothing changed" "$(psql -XAtq -c 'SELECT count(*) FROM "TransferAttempt"')" "$before"
# the preflight's payout_freshness query (lib/finance/payout-preflight.server.ts) must agree with the report
pq=$(python3 -c "import re;s=open('lib/finance/payout-preflight.server.ts').read();print(re.search(r'PAYOUT_QUEUE_SQL = \\x60(.*?)\\x60',s,re.S).group(1).replace('\$1::text[]',\"ARRAY['EXISTING_TRANSFERS_SEVERAL','EXISTING_TRANSFERS_UNLISTED','EXISTING_TRANSFER_REVERSED']::text[]\"))")
check "preflight payout_freshness agrees (n|cents)" "$(PGOPTIONS='-c default_transaction_read_only=on' psql -XAtq -F'|' -c "SELECT n, cents FROM ($pq) q")" "3|7500"
[[ $fail == 0 ]] && echo "ALL PASS" || { echo "FAILED"; exit 1; }
