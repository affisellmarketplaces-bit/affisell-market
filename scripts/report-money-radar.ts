/**
 * READ-ONLY money radar: one plain-language diagnosis per order that touched money, ranked by money at risk
 * (lib/finance/order-money-diagnosis.ts). Detects and explains, never repairs, never calls Stripe.
 *
 *   DATABASE_URL='<url>' npm run report:money-radar [-- --days 120] [--json] [--order <id>]
 *
 * Same safety as report:money-invariants: explicit URL (.env files are never read), server-enforced read-only session
 * (`default_transaction_read_only=on`). Output = order ids, codes, amounts, explanations — no personal data.
 * Exit: 0 all healthy · 1 watch only · 2 action required or loss detected · 3 usage or database error.
 */
import { summarizeDiagnoses } from "../lib/finance/order-money-diagnosis"
import { runMoneyRadar } from "../lib/finance/money-radar.server"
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
  const orderIdx = argv.indexOf("--order")
  const onlyOrder = orderIdx >= 0 ? argv[orderIdx + 1] : undefined
  const json = argv.includes("--json")
  const since = new Date(Date.now() - days * 86_400_000)
  const now = new Date()

  const { PrismaClient } = await import("@prisma/client")
  const prisma = new PrismaClient({ datasources: { db: { url: withReadOnlySession(url) } }, log: [] })
  try {
    const diagnoses = await runMoneyRadar(prisma, { since, now, onlyOrderId: onlyOrder })
    const summary = summarizeDiagnoses(diagnoses)
    if (json) {
      console.log(JSON.stringify({ since: since.toISOString(), summary, diagnoses: diagnoses.filter((d) => d.verdict !== "healthy") }, null, 2))
    } else {
      console.log(`[money-radar] orders since ${since.toISOString().slice(0, 10)}: ${summary.orders} ${JSON.stringify(summary.byVerdict)}`)
      console.log(`[money-radar] money at risk: ${(summary.atRiskCents / 100).toFixed(2)} €`)
      for (const [nature, n] of Object.entries(summary.byNature)) {
        if (n.orders) console.log(`   ${nature}: ${n.orders} order(s), ${(n.atRiskCents / 100).toFixed(2)} € (recoverable ${(n.recoverableCents / 100).toFixed(2)} €)`)
      }
      for (const c of summary.byCode) console.log(`   ${c.code}: ${c.orders} order(s), ${(c.atRiskCents / 100).toFixed(2)} €`)
      for (const q of summary.queue.slice(0, 20)) {
        const d = diagnoses.find((x) => x.orderId === q.orderId)!
        console.log(`\n   [P${q.priority} ${d.verdict}] ${d.orderId} — at risk ${(d.atRiskCents / 100).toFixed(2)} €`)
        for (const f of d.findings) {
          console.log(`     · [${f.nature}] ${f.explanation}`)
          console.log(`       pourquoi : ${f.reasoning}`)
          console.log(`       preuves : ${f.evidence.join(" · ")}`)
          console.log(`       → ${f.nextStep} (${f.actor}, récupérable ${(f.recoverableCents / 100).toFixed(2)} €)`)
        }
      }
    }
    if (summary.byVerdict.loss_detected + summary.byVerdict.action_required > 0) return 2
    return summary.byVerdict.watch > 0 ? 1 : 0
  } finally {
    await prisma.$disconnect()
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`[money-radar] error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(3)
  },
)
