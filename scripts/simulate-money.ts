/**
 * Money crisis simulator — LOCAL ONLY (no database, no Stripe, no network). Plays N hostile checkout histories through
 * the real pure money rules (lib/finance/money-simulation.ts) and prints what Affisell would lose under each Légion
 * recovery policy, plus how often reversals fail for good.
 *
 *   npx tsx --conditions=react-server scripts/simulate-money.ts [--runs 5000] [--reversal-fail 0.15] [--refund-fail 0.05]
 */
import { simulateCheckout } from "../lib/finance/money-simulation"
import type { LegionRecoveryPolicy } from "../lib/legion/override-recovery"

const argv = process.argv.slice(2)
const num = (flag: string, d: number) => {
  const i = argv.indexOf(flag)
  const v = i >= 0 ? Number(argv[i + 1]) : d
  return Number.isFinite(v) ? v : d
}
const runs = Math.max(1, Math.floor(num("--runs", 5000)))
const reversalFailRate = num("--reversal-fail", 0.15)
const refundFailRate = num("--refund-fail", 0.05)
const eur = (c: number) => `${(c / 100).toFixed(2)} €`

for (const policy of ["none", "proportional", "full_on_full_refund"] as LegionRecoveryPolicy[]) {
  let orders = 0
  let charged = 0
  let lossOrders = 0
  let lossCents = 0
  let legionLossCents = 0
  let permanent = 0
  let violations = 0
  let refundedOrders = 0
  for (let seed = 1; seed <= runs; seed += 1) {
    const r = simulateCheckout({ seed, legionPolicy: policy, reversalFailRate, refundFailRate })
    violations += r.violations.length
    permanent += r.permanentFailures
    for (const o of r.orders) {
      orders += 1
      charged += o.totalCents
      if (r.refunds.some((x) => x.orderId === o.id && x.status === "succeeded")) refundedOrders += 1
      const kept = r.keptByOrder[o.id]!
      if (kept < -1) {
        lossOrders += 1
        lossCents += -kept
        const sponsor = r.transfers.find((t) => t.orderId === o.id && t.role === "LEGION_SPONSOR")
        if (sponsor) legionLossCents += Math.min(-kept, sponsor.amountCents - sponsor.reversedCents)
      }
    }
  }
  console.log(
    `[simulate-money] policy=${policy.padEnd(20)} runs=${runs} orders=${orders} refunded=${refundedOrders} ` +
      `loss orders=${lossOrders} loss=${eur(lossCents)} (Légion ${eur(legionLossCents)}, ${((lossCents / Math.max(1, charged)) * 100).toFixed(3)} % of sales) ` +
      `permanent reversal failures=${permanent} rule violations=${violations}`,
  )
}
