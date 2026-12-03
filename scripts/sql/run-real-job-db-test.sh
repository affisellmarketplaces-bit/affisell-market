#!/usr/bin/env bash
# Runs lib/__tests__/process-transfers-two-schedulers-db.test.ts (the REAL payout job, two schedulers, faults) where the
# native Prisma engine cannot be downloaded: generates a client with the WASM query compiler + the pg driver adapter in a
# temp dir, then runs the test against a FRESH copy of a LOCAL template database. Local throwaway databases only.
#   PGHOST=/tmp PGPORT=55432 PGUSER=postgres TEMPLATE_DB=affi bash scripts/sql/run-real-job-db-test.sh
set -euo pipefail
[[ "${PGHOST:-}" =~ ^(/|localhost$|127\.0\.0\.1$) ]] || { echo "refused: local PostgreSQL only"; exit 2; }
work=$(mktemp -d); trap 'rm -rf "$work"; psql -XAtq -d postgres -c "DROP DATABASE IF EXISTS h_realjob WITH (FORCE)" >/dev/null' EXIT
(cd "$work" && npm init -y >/dev/null && npm i --silent --no-audit --no-fund prisma@6.19.3 @prisma/client@6.19.3 @prisma/adapter-pg@6.19.3 pg >/dev/null)
python3 - "$work" <<'PY'
import sys; w=sys.argv[1]
s=open('prisma/schema.prisma').read().replace('generator client {\n  provider = "prisma-client-js"\n}',
 'generator client {\n  provider        = "prisma-client-js"\n  previewFeatures = ["driverAdapters", "queryCompiler"]\n  engineType      = "client"\n  output          = "./gen"\n}',1)
open(w+'/schema.prisma','w').write(s)
PY
touch "$work/no-engine"
(cd "$work" && PRISMA_QUERY_ENGINE_LIBRARY="$work/no-engine" PRISMA_SCHEMA_ENGINE_BINARY=/bin/false PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING=1 \
  DATABASE_URL=postgresql://x@localhost/x DIRECT_URL=postgresql://x@localhost/x npx prisma generate --schema schema.prisma >/dev/null)
psql -XAtq -d postgres -c "DROP DATABASE IF EXISTS h_realjob WITH (FORCE)" -c "CREATE DATABASE h_realjob TEMPLATE ${TEMPLATE_DB:-affi}"
RUN_DB_TESTS=1 REAL_JOB_PRISMA_CLIENT="$work/gen" REAL_JOB_NODE_MODULES="$work/node_modules" \
  REAL_JOB_DATABASE_URL="postgresql://${PGUSER:-postgres}@localhost/h_realjob?host=${PGHOST}&port=${PGPORT:-5432}" \
  npx vitest run lib/__tests__/process-transfers-two-schedulers-db.test.ts
