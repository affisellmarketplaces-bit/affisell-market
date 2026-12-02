/**
 * READ-ONLY reconciliation report (lib/reliability/reconcile): inconsistencies between orders, payments, refunds,
 * Stripe webhooks, supplier-purchase claims and deliveries — classed by severity, with references, explanation,
 * observed / expected state and a PROPOSED action. Detects, never repairs.
 *
 *   DATABASE_URL='<url>' npm run report:reconciliation [-- --days 120] [--json] [--check status_vs_settlement,…]
 *
 * The URL is passed explicitly (.env files are never read) and the session is made server-side read-only
 * (`default_transaction_read_only=on`): PostgreSQL itself refuses any write. Output: ids and codes only.
 * Exit: 0 clean · 1 medium / low / info only · 2 at least one critical / high · 3 usage or database error.
 */
import { reconcileExitCode } from "../lib/reliability/reconcile/checks"
import { CHECK_NAMES, runReconciliation, type CheckName } from "../lib/reliability/reconcile/engine.server"
import { withReadOnlySession } from "./prisma-explicit-db.mjs"

async function main(): Promise<number> {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) {
    console.error("DATABASE_URL is not set. Pass it explicitly (this script never reads .env files).")
    return 3
  }
  const argv = process.argv.slice(2)
  const daysIdx = argv.indexOf("--days")
  const days = daysIdx >= 0 ? Number(argv[daysIdx + 1]) : 120
  if (!Number.isFinite(days) || days <= 0) {
    console.error("--days must be a positive number")
    return 3
  }
  const checkIdx = argv.indexOf("--check")
  const checks = checkIdx >= 0 ? (argv[checkIdx + 1] ?? "").split(",").map((c) => c.trim()) : undefined
  const unknown = checks?.filter((c) => !(CHECK_NAMES as readonly string[]).includes(c)) ?? []
  if (unknown.length) {
    console.error(`unknown check(s): ${unknown.join(", ")} — known: ${CHECK_NAMES.join(", ")}`)
    return 3
  }
  const since = new Date(Date.now() - days * 86_400_000)
  const { PrismaClient } = await import("@prisma/client")
  const prisma = new PrismaClient({ datasources: { db: { url: withReadOnlySession(url) } }, log: [] })
  try {
    const findings = await runReconciliation(prisma, { since, checks: checks as CheckName[] | undefined })
    if (argv.includes("--json")) console.log(JSON.stringify({ since: since.toISOString(), findings }, null, 2))
    else {
      console.log(`[reconciliation] since ${since.toISOString().slice(0, 10)}: ${findings.length} finding(s)`)
      for (const f of findings.slice(0, 100)) {
        console.log(`  [${f.severity}] ${f.code} ${JSON.stringify(f.refs)}`)
        console.log(`     observed: ${f.observed}\n     expected: ${f.expected}\n     proposed (${f.authorization}): ${f.proposedAction}`)
      }
      if (findings.length > 100) console.log(`  … ${findings.length - 100} more (use --json)`)
    }
    return reconcileExitCode(findings)
  } finally {
    await prisma.$disconnect()
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[reconciliation] error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(3)
  },
)
