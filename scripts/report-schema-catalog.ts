/**
 * MIG-02 — READ-ONLY: which models of prisma/schema.prisma does a real database NOT serve (missing table / column,
 * different type or nullability)? Catalogue only (information_schema): no row of application data is read.
 *
 *   DATABASE_URL='<url>' npm run report:schema-catalog [-- --json]
 *
 * The URL is passed explicitly (.env files are never read) and the session is server-side read-only
 * (`default_transaction_read_only=on`).
 * Exit: 0 every model served · 1 medium only · 2 at least one critical/high · 3 usage or database error.
 */
import { readFileSync } from "node:fs"

import {
  catalogDiffExitCode,
  type CatalogColumnRow,
  diffSchemaAgainstCatalog,
  parsePrismaSchemaTables,
} from "../lib/db/schema-catalog-diff"
import { withReadOnlySession } from "./prisma-explicit-db.mjs"

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) {
    console.error("[report:schema-catalog] DATABASE_URL is required (pass it explicitly; .env files are not read).")
    return 3
  }
  const expected = parsePrismaSchemaTables(readFileSync("prisma/schema.prisma", "utf8"))
  const { PrismaClient } = await import("@prisma/client")
  const client = new PrismaClient({ datasources: { db: { url: withReadOnlySession(url) } }, log: [] })
  try {
    const rows = await client.$queryRaw<CatalogColumnRow[]>`
      SELECT table_name, column_name, is_nullable, data_type, udt_name
      FROM information_schema.columns
      WHERE table_schema = current_schema()`
    const findings = diffSchemaAgainstCatalog(expected, rows)
    if (process.argv.includes("--json")) {
      console.log(JSON.stringify({ models: expected.length, findings }, null, 2))
    } else {
      console.log(`Schema models checked: ${expected.length}`)
      if (findings.length === 0) console.log("OK — the database serves every model of schema.prisma.")
      for (const f of findings) {
        const where = "column" in f ? `${f.table}.${f.column}` : f.table
        const extra = f.kind === "type_mismatch" ? ` (expected ${f.expected}, found ${f.actual})` : ""
        console.log(`[${f.severity}] ${f.kind} ${where}${extra}`)
      }
    }
    return catalogDiffExitCode(findings)
  } finally {
    await client.$disconnect()
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[report:schema-catalog] error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`)
    process.exit(3)
  },
)
