import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/**
 * INVENTORY of every writer of `Order.status` / `Order.paymentSettlementStatus` / `BlindDropshipOrder.status`.
 *
 * The order → money state machine (`lib/orders/order-state-machine.ts`) is adopted writer by writer. Until a writer is
 * migrated it is listed here, FROZEN, with the event it represents and its risk. The test fails when:
 *   - a NEW file writes one of these columns without referencing the machine (or a guard it composes) — a new
 *     writer must go through it from day one;
 *   - a listed file no longer writes them (the list must stay true — remove the entry);
 *   - a file marked `guarded` stops referencing its guard.
 * Detection: `<client>.order|blindDropshipOrder.update|updateMany|upsert|create|createMany(` calls whose argument
 * mentions `status:` / `paymentSettlementStatus:`, plus indirect `<obj>.status = "…"` / `<obj>.paymentSettlementStatus =`
 * assignments in a file that calls `order.update`. Raw SQL `UPDATE "Order"` is refused everywhere.
 */

type Entry = {
  model: "order" | "blind"
  event: string
  /** none = no money-state guard; partial = guarded by status only / not race-safe; guarded = uses the machine or its helpers. */
  guard: "none" | "partial" | "guarded"
  risk: "high" | "medium" | "low" | "script"
}

const GUARD_MARKERS = [
  "order-state-machine",
  "decideMarketplaceShipmentWrite",
  "isOrderClosedForPayout",
  "statusAfterPaymentConfirmed",
  "settlementAfterSchedule",
  "settlementAfterTransfersSucceeded",
  "statusWhenDisputeOpens",
  "statusWhenDisputeReleased",
  "order-write-guard",
  "guarded-shipment-write",
]

export const STATUS_WRITERS: Record<string, Entry> = {
  // ── Shipping / fulfilment (the #68 class of defect: can a "shipped" re-open a closed order?) ──────────────────────
  // Step 2: "preparing" is a conditional write (whereOrderAccepts); shipments go through writeOrderShipment.
  "lib/fulfillment/orchestrator.ts": { model: "order", event: "preparing (auto-buy) — shipped via MIGRATED writer", guard: "guarded", risk: "low" },
  // Step 4: "preparing" in ONE statement conditioned by whereOrderAccepts("preparing_status"); "shipped" is MIGRATED.
  "app/api/supplier/orders/[orderId]/route.ts": { model: "order", event: "preparing (supplier action) — shipped via MIGRATED writer", guard: "guarded", risk: "low" },
  // Step 4: the ONE writer of "fulfilling" (AliExpress DS fulfil, auto-buy, dry run) — whereOrderMayRecordSupplierOrder.
  "lib/orders/supplier-order-record.server.ts": { model: "order", event: "fulfilling (supplier order placed)", guard: "guarded", risk: "low" },
  "lib/digital-delivery/instant-fulfill.ts": { model: "order", event: "shipped (digital delivery)", guard: "none", risk: "medium" },
  "lib/booking/confirm-pass.ts": { model: "order", event: "shipped (booking pass)", guard: "none", risk: "medium" },
  // ── Payment ──────────────────────────────────────────────────────────────────────────────────────────────────────
  "lib/stripe-marketplace-fulfill.ts": { model: "order", event: "order created at payment (paid / PENDING)", guard: "none", risk: "low" },
  "lib/transfers/schedule-from-checkout.ts": { model: "order", event: "payment_confirmed (schedule)", guard: "guarded", risk: "low" },
  "lib/marketplace-checkout.ts": { model: "order", event: "order created (pending)", guard: "none", risk: "low" },
  "lib/boutique/create-reseller-order.server.ts": { model: "order", event: "order created (reseller)", guard: "none", risk: "low" },
  "lib/stripe-checkout-session-expired.ts": { model: "order", event: "cancelled (checkout expired)", guard: "none", risk: "low" },
  // Step 4: claim carries whereOrderPayable; SETTLED only under SETTLEMENT_MAY_SETTLE (G3).
  "lib/stripe-lightning.ts": { model: "order", event: "transfers_settled (Lightning)", guard: "guarded", risk: "low" },
  "lib/transfers/process-transfers.ts": { model: "order", event: "transfers_settled", guard: "guarded", risk: "low" },
  // ── Refunds, disputes, cancellations ─────────────────────────────────────────────────────────────────────────────
  "lib/stripe-commission-refund.ts": { model: "order", event: "refund_partial / refund_full", guard: "none", risk: "low" },
  "lib/payout-reversal-safety.ts": { model: "order", event: "refund_full (clawback pending)", guard: "none", risk: "low" },
  "lib/cron/retry-pending-clawback.ts": { model: "order", event: "clawback_completed", guard: "none", risk: "low" },
  "lib/stripe-dispute.ts": { model: "order", event: "dispute_opened / won / lost", guard: "guarded", risk: "low" },
  "lib/emails/notify-order-cancelled.ts": { model: "order", event: "cancelled (paid → refunded)", guard: "partial", risk: "low" },
  "lib/booking/cancel-order.ts": { model: "order", event: "cancelled (booking)", guard: "partial", risk: "low" },
  // ── Blind dropship ───────────────────────────────────────────────────────────────────────────────────────────────
  "lib/blind-dropship-checkout.ts": { model: "blind", event: "order created (pending_payment)", guard: "none", risk: "low" },
  "lib/stripe-webhook-processor.ts": { model: "blind", event: "payment_confirmed (pending_payment → paid)", guard: "partial", risk: "low" },
  "lib/blind-dropship-fulfill.ts": { model: "blind", event: "fulfilling / failed / awaiting_manual_payment", guard: "none", risk: "medium" },
  "app/api/webhooks/supplier/tracking/route.ts": { model: "blind", event: "tracking_received (#66, session B)", guard: "partial", risk: "medium" },
  // ── Scripts (local / one-off; never run on production without the production guard) ─────────────────────────────
  "scripts/cleanup-stale-pending-orders.ts": { model: "order", event: "cancelled (cleanup)", guard: "none", risk: "script" },
  "scripts/create-test-order-three-way.ts": { model: "order", event: "test fixture", guard: "none", risk: "script" },
  "scripts/prepare-lightning-e2e-test.ts": { model: "order", event: "test fixture", guard: "none", risk: "script" },
  "scripts/seed-social-proof-local.ts": { model: "order", event: "local seed", guard: "none", risk: "script" },
  "scripts/verify-cgv-checkout-trace.ts": { model: "order", event: "test fixture", guard: "none", risk: "script" },
}

/**
 * Writers MIGRATED to the guarded shipment writer (step 2). They must not write `status` / `paymentSettlementStatus`
 * themselves any more (the scan must not find them) and must call `writeOrderShipment`; the central writer must keep
 * its conditional clauses. A regression (someone re-adds `prisma.order.update({ … status: "shipped" })`) fails here.
 */
export const MIGRATED_WRITERS: Record<string, { event: string; via: string | string[] }> = {
  "lib/suppliers/sync-order-status.ts": { event: "shipped/delivered (partner status cron)", via: "writeOrderShipment" },
  "lib/autods/apply-tracking-update.ts": { event: "shipped/delivered (AutoDS)", via: "writeOrderShipment" },
  "lib/fulfillment/orchestrator.ts": { event: "shipped (fulfilment group tracking)", via: "writeOrderShipment" },
  // Step 3: #68's route — closes its dispute race and its duplicate notifications.
  "app/api/webhooks/supplier-order/route.ts": { event: "shipped/delivered (partner webhook, #68)", via: "writeOrderShipment" },
  // Step 4: the five writers left after step 3 (Lightning is listed above as guarded: it writes no order status).
  "app/api/supplier/orders/[orderId]/route.ts": { event: "shipped (supplier action)", via: "writeOrderShipment" },
  "app/api/orders/[id]/mark-shipped/route.ts": { event: "shipped (manual)", via: "writeOrderShipment" },
  "lib/aliexpress-fulfill-order.ts": { event: "fulfilling (AliExpress DS)", via: "recordSupplierOrderPlaced" },
  "lib/fulfillment/auto-buy.ts": { event: "fulfilling / shipped (auto-buy)", via: ["recordSupplierOrderPlaced", "writeOrderShipment"] },
}
const CENTRAL_WRITER = "lib/orders/guarded-shipment-write.server.ts"

const ROOT = process.cwd()
const DIRS = ["lib", "app", "scripts"]
const CALL = /\b(?:prisma|tx|db|client|fulfillmentPrisma|prismaClient)\.(order|blindDropshipOrder)\.(update|updateMany|upsert|create|createMany)\s*\(/g

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__") continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) files(p, out)
    else if (/\.(ts|tsx|mjs)$/.test(name)) out.push(p)
  }
  return out
}

function argumentOf(src: string, from: number): string {
  let depth = 1
  let i = from
  while (i < src.length && depth > 0) {
    if (src[i] === "(") depth += 1
    else if (src[i] === ")") depth -= 1
    i += 1
  }
  return src.slice(from, i)
}

function writers(): Map<string, Set<"order" | "blind">> {
  const out = new Map<string, Set<"order" | "blind">>()
  const add = (f: string, m: "order" | "blind") => out.set(f, (out.get(f) ?? new Set()).add(m))
  for (const dir of DIRS) {
    for (const abs of files(join(ROOT, dir))) {
      const rel = abs.slice(ROOT.length + 1)
      const src = readFileSync(abs, "utf8")
      for (const m of src.matchAll(CALL)) {
        const arg = argumentOf(src, (m.index ?? 0) + m[0].length)
        const data = arg.includes("data:") ? arg.slice(arg.indexOf("data:")) : arg
        if (/\b(status|paymentSettlementStatus)\s*:/.test(data)) add(rel, m[1] === "order" ? "order" : "blind")
      }
      if (/\b(?:prisma|tx)\.order\.update/.test(src) && /\b(?:data|orderData)\.(status|paymentSettlementStatus)\s*=/.test(src)) add(rel, "order")
    }
  }
  return out
}

describe("Order / BlindDropshipOrder status writers — inventory (state machine adoption)", () => {
  const found = writers()

  it("no NEW writer bypasses the state machine", () => {
    const unknown = [...found.keys()].filter((f) => !(f in STATUS_WRITERS)).filter((f) => {
      const src = readFileSync(join(ROOT, f), "utf8")
      return !GUARD_MARKERS.some((m) => src.includes(m))
    })
    expect(unknown, "write Order/BlindDropshipOrder status through lib/orders/order-state-machine.ts").toEqual([])
  })

  it("every listed writer still writes (the list stays true)", () => {
    const stale = Object.keys(STATUS_WRITERS).filter((f) => !found.has(f))
    expect(stale, "remove these entries: they no longer write a status").toEqual([])
  })

  it("writers marked guarded really reference a guard", () => {
    const lost = Object.entries(STATUS_WRITERS)
      .filter(([, e]) => e.guard === "guarded")
      .filter(([f]) => !GUARD_MARKERS.some((m) => readFileSync(join(ROOT, f), "utf8").includes(m)))
      .map(([f]) => f)
    expect(lost).toEqual([])
  })

  it("no raw SQL writes an order status", () => {
    const raw: string[] = []
    for (const dir of DIRS) {
      for (const abs of files(join(ROOT, dir))) {
        if (/UPDATE\s+"(Order|BlindDropshipOrder)"\s+SET[^;]*\b(status|"status"|"paymentSettlementStatus")/i.test(readFileSync(abs, "utf8"))) {
          raw.push(abs.slice(ROOT.length + 1))
        }
      }
    }
    expect(raw).toEqual([])
  })

  it("migration backlog: no unguarded HIGH-risk writer is left (step 2 migrated the three)", () => {
    const high = Object.entries(STATUS_WRITERS)
      .filter(([, e]) => e.risk === "high" && e.guard === "none")
      .map(([f]) => f)
    expect(high).toEqual([])
  })

  it("migrated writers call the guarded writer and no longer write a status directly", () => {
    const problems: string[] = []
    for (const [f, m] of Object.entries(MIGRATED_WRITERS)) {
      const src = readFileSync(join(ROOT, f), "utf8")
      for (const via of Array.isArray(m.via) ? m.via : [m.via]) {
        if (!src.includes(`${via}(`)) problems.push(`${f}: does not call ${via}`)
      }
      if (/status:\s*"fulfilling"/.test(src) && !src.includes("recordSupplierOrderPlaced(")) problems.push(`${f}: writes "fulfilling" itself`)
      if (/\b(?:prisma|tx|fulfillmentPrisma)\.order\.update\s*\(/.test(src)) problems.push(`${f}: unconditional order.update is back`)
      if (/status:\s*"(shipped|delivered|completed)"/.test(src)) problems.push(`${f}: writes a shipped/delivered status itself`)
    }
    expect(problems).toEqual([])
  })

  it("step 4: the money conditions stay in the statements (supplier order record, Lightning claim + settlement, preparing)", () => {
    const rec = readFileSync(join(ROOT, "lib/orders/supplier-order-record.server.ts"), "utf8")
    expect(rec).toContain("whereOrderMayRecordSupplierOrder(orderId)")
    expect(rec).not.toMatch(/\.order\.update\s*\(/)
    const ln = readFileSync(join(ROOT, "lib/stripe-lightning.ts"), "utf8")
    expect(ln).toContain("whereOrderPayable(orderId)")
    expect(ln).toContain("SETTLEMENT_MAY_SETTLE")
    expect(ln).not.toMatch(/\.order\.update\s*\(/)
    // Step 4b: process-transfers decides SETTLED in the statement too (no snapshot-computed settlement write).
    const pt = readFileSync(join(ROOT, "lib/transfers/process-transfers.ts"), "utf8")
    expect(pt).toContain("SETTLEMENT_MAY_SETTLE")
    expect(pt).not.toMatch(/paymentSettlementStatus\s*=\s*settlementAfterTransfersSucceeded/)
    const sup = readFileSync(join(ROOT, "app/api/supplier/orders/[orderId]/route.ts"), "utf8")
    expect(sup).toContain('whereOrderAccepts("preparing_status", orderId)')
  })

  it("the central writer keeps its conditional clauses and the first-shipment claim", () => {
    const src = readFileSync(join(ROOT, CENTRAL_WRITER), "utf8")
    expect(src).toContain('whereOrderAccepts(kind, orderId)')
    expect(src).toContain("shippedAt: null")
    expect(src).toContain('transitionOrder(')
    expect(src).not.toMatch(/\.order\.update\s*\(/)
  })
})
