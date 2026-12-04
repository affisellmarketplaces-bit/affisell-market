#!/usr/bin/env bash
# Proof on a REAL PostgreSQL that the supplier-tracking write is atomic (#66, B2).
# Two sessions send the SAME "shipped" update at the same time; the second blocks on the row lock, then PostgreSQL
# re-evaluates the WHERE against the committed row (READ COMMITTED) and updates 0 rows — so only one delivery notifies.
# The old predicate (status NOT IN …, no idempotence term) updates the row twice.
#
# LOCAL ONLY: creates and drops a throw-away database `tracking_race_<pid>`.
#   PGHOST=/tmp PGPORT=55432 PGUSER=postgres bash scripts/sql/test-supplier-tracking-race.sh
set -euo pipefail
case "${PGHOST:-}" in /*|localhost|127.0.0.1|::1) ;; *) echo "refused: PGHOST must be a local socket or localhost" >&2; exit 2 ;; esac
DB="tracking_race_$$"
P=(psql -X -tA -v ON_ERROR_STOP=1)
"${P[@]}" -d postgres -c "create database $DB" >/dev/null
trap '"${P[@]}" -d postgres -c "drop database if exists $DB" >/dev/null' EXIT
"${P[@]}" -d "$DB" -c 'create table "BlindDropshipOrder"(id text primary key, status text not null, "trackingNumber" text, "trackingCarrier" text)' >/dev/null

# Same predicate as app/api/webhooks/supplier/tracking/route.ts (Prisma `not` + explicit null branches = IS DISTINCT FROM).
NEW="UPDATE \"BlindDropshipOrder\" SET status='shipped', \"trackingNumber\"='TRK1', \"trackingCarrier\"='UPS'
 WHERE id='bo1' AND (status IN ('paid','fulfilling') OR (status='shipped' AND (\"trackingNumber\" IS NULL OR \"trackingNumber\" <> 'TRK1' OR \"trackingCarrier\" IS NULL OR \"trackingCarrier\" <> 'UPS')))"
OLD="UPDATE \"BlindDropshipOrder\" SET status='shipped', \"trackingNumber\"='TRK1', \"trackingCarrier\"='UPS'
 WHERE id='bo1' AND status NOT IN ('pending_payment','refunded','cancelled','canceled')"

race() {
  "${P[@]}" -d "$DB" -c "delete from \"BlindDropshipOrder\"" -c "insert into \"BlindDropshipOrder\" values ('bo1','$2',$3,$4)" >/dev/null
  local f; f=$(mktemp)
  printf 'BEGIN;\n%s;\nSELECT pg_sleep(1);\nCOMMIT;\n' "$1" | "${P[@]}" -d "$DB" >"$f" 2>&1 &
  sleep 0.3
  local s2; s2=$("${P[@]}" -d "$DB" -c "$1" 2>&1 | grep -o 'UPDATE [0-9]*' || true)
  wait
  echo "$(grep -o 'UPDATE [0-9]*' "$f") / $s2"
  rm -f "$f"
}
fail=0
check() { if [ "$2" = "$3" ]; then echo "PASS  $1: $2"; else echo "FAIL  $1: got '$2', expected '$3'"; fail=1; fi; }
check "new predicate, 2 concurrent identical deliveries" "$(race "$NEW" paid null null)" "UPDATE 1 / UPDATE 0"
check "old predicate, 2 concurrent identical deliveries (the defect)" "$(race "$OLD" paid null null)" "UPDATE 1 / UPDATE 1"
check "new predicate, shipped order with NULL tracking is completed" "$(race "$NEW" shipped null null | cut -d/ -f1 | xargs)" "UPDATE 1"
for s in failed awaiting_manual_payment pending_payment refunded; do
  check "new predicate refuses $s" "$(race "$NEW" "$s" null null | cut -d/ -f1 | xargs)" "UPDATE 0"
done
exit $fail
