import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { ordersBlockingSupplierPurchase } from "@/lib/orders/order-write-guard"
import { beginSupplierPurchase, guardSupplierPurchase } from "@/lib/supplier-purchase/guard.server"
import { memoryClaimStore } from "@/lib/supplier-purchase/memory-claim-store"
import {
  classifyClosedOrderPurchase,
  ORDER_FENCE_SQL,
  orderFenceVerdict,
  orderIdsOfPurchaseKeys,
} from "@/lib/supplier-purchase/order-fence"

const ENV = {
  SUPPLIER_PURCHASES_ENABLED: "true",
  SUPPLIER_PURCHASE_CHANNELS: "cj,supplier_payment",
  SUPPLIER_PURCHASE_DAILY_LIMITS: "cj=unlimited,supplier_payment=unlimited",
}
const STATUSES = ["paid", "Paid", "PAID", "preparing", "shipped", "completed", "refunded", "cancelled", "disputed", "pending_payment", "payment_failed", ""]
const SETTLEMENTS = ["PENDING", "PAID", "SETTLED", "PARTIALLY_REFUNDED", "REFUNDED", "REFUND_PENDING_CLAWBACK", "FAILED", "CANCELLED"]

describe("order money fence — the rule is the state machine's, not a new one", () => {
  it("decides exactly like ordersBlockingSupplierPurchase on every status × settlement", () => {
    for (const status of STATUSES)
      for (const paymentSettlementStatus of SETTLEMENTS) {
        const row = { id: "o", status, paymentSettlementStatus }
        const machine = ordersBlockingSupplierPurchase([row])
        const verdict = orderFenceVerdict(["o"], [row])
        expect(verdict, `${status}/${paymentSettlementStatus}`).toBe(machine.length ? `${machine[0]!.reason}:o` : null)
      }
  })
  it("a missing row is a refusal (fail-closed); only order: keys are fenced", () => {
    expect(orderFenceVerdict(["a"], [])).toBe("order_missing:a")
    expect(orderIdsOfPurchaseKeys(["order:b", "order:a", "order:a", "blind:x:y", "china:z", "order: "])).toEqual(["a", "b"])
  })
  it("the in-transaction read locks the rows FOR SHARE in a stable order", () => {
    expect(ORDER_FENCE_SQL.lock).toMatch(/ORDER BY "id" FOR SHARE$/)
    expect(ORDER_FENCE_SQL.read).not.toMatch(/FOR (SHARE|UPDATE)/)
  })
})

describe("claim store with the fence (memory model; the SQL is proven on PostgreSQL by scripts/sql/test-supplier-purchase-order-fence.ts)", () => {
  const orders = () =>
    new Map([
      ["paid", { status: "paid", paymentSettlementStatus: "PAID" }],
      ["ref", { status: "refunded", paymentSettlementStatus: "REFUNDED" }],
      ["disp", { status: "disputed", paymentSettlementStatus: "PAID" }],
    ])

  it("refuses a closed / disputed / missing order and claims nothing", async () => {
    const store = memoryClaimStore({}, orders())
    for (const [key, reason] of [
      ["order:ref", "order_closed:ref"],
      ["order:disp", "dispute_open:disp"],
      ["order:nope", "order_missing:nope"],
    ] as const) {
      const r = await beginSupplierPurchase({ channel: "cj", path: "t", keys: [key], env: ENV, store })
      expect(r.kind).toBe("blocked")
      expect(r.kind === "blocked" && r.decision.reason).toBe("order_not_purchasable")
      expect(r.kind === "blocked" && r.decision.detail).toBe(reason)
      expect(store.rows.has(key)).toBe(false)
    }
  })

  it("a refund between claim and wallet debit → nothing debited", async () => {
    const o = orders()
    const store = memoryClaimStore({ p: 5000 }, o)
    const r = await beginSupplierPurchase({ channel: "supplier_payment", path: "t", keys: ["order:paid"], env: ENV, store })
    expect(r.kind).toBe("claimed")
    o.set("paid", { status: "refunded", paymentSettlementStatus: "REFUNDED" })
    if (r.kind !== "claimed") return
    expect(await store.debitWalletForClaim(r.held.keys, r.held.token, "p", 1000)).toBe("order_not_purchasable")
    expect(store.wallets.p).toBe(5000)
  })

  it("a held claim continued after a refund never calls the supplier; a paid claim becomes uncertain", async () => {
    const o = orders()
    const store = memoryClaimStore({ p: 5000 }, o)
    const r = await beginSupplierPurchase({ channel: "supplier_payment", path: "t", keys: ["order:paid"], env: ENV, store })
    if (r.kind !== "claimed") throw new Error("not claimed")
    expect(await store.debitWalletForClaim(r.held.keys, r.held.token, "p", 1000)).toBe("debited")
    o.set("paid", { status: "refunded", paymentSettlementStatus: "REFUNDED" })
    let sent = 0
    const g = await guardSupplierPurchase(
      { channel: "cj", path: "worker", keys: ["order:paid"], heldToken: r.held.token, env: ENV, store },
      async () => {
        sent += 1
        return { kind: "placed", supplierOrderId: "S", value: null }
      },
    )
    expect(sent).toBe(0)
    expect(g.kind === "blocked" && g.decision.reason).toBe("order_not_purchasable")
    expect(store.rows.get("order:paid")!.status).toBe("uncertain")
  })

  it("a paid order still goes through end to end (no regression), and a store without orders behaves as before", async () => {
    const fenced = await guardSupplierPurchase(
      { channel: "cj", path: "t", keys: ["order:paid"], env: ENV, store: memoryClaimStore({}, orders()) },
      async () => ({ kind: "placed", supplierOrderId: "S", value: null }),
    )
    expect(fenced.kind).toBe("sent")
    const legacy = await guardSupplierPurchase(
      { channel: "cj", path: "t", keys: ["order:anything"], env: ENV, store: memoryClaimStore() },
      async () => ({ kind: "placed", supplierOrderId: "S", value: null }),
    )
    expect(legacy.kind).toBe("sent")
  })
})

describe("report — a purchase on an order closed afterwards is never silent", () => {
  const base = { channel: "cj", supplierOrderId: "S1", paidCents: null, paymentRef: null, orderId: "o" }
  it("placed / paid / in flight on a closed order are reported with an action; an open order is not", () => {
    expect(classifyClosedOrderPurchase({ ...base, id: "order:o", status: "placed", orderStatus: "refunded", orderSettlement: "REFUNDED" })?.kind).toBe("placed_on_closed_order")
    expect(classifyClosedOrderPurchase({ ...base, id: "order:o", status: "uncertain", paidCents: 900, orderStatus: "cancelled", orderSettlement: "CANCELLED" })?.kind).toBe("paid_on_closed_order")
    expect(classifyClosedOrderPurchase({ ...base, id: "order:o", status: "claimed", orderStatus: "disputed", orderSettlement: "PAID" })?.reason).toBe("dispute_open")
    expect(classifyClosedOrderPurchase({ ...base, id: "order:o", status: "placed", orderStatus: "shipped", orderSettlement: "PAID" })).toBeNull()
  })
})

describe("engine — an order closed before its purchase is not pushed back into the ops queue", () => {
  const src = readFileSync("lib/auto-order/engine.ts", "utf8")
  it("the claim refusal and the payment refusal both skip MANUAL_REQUIRED for order_not_purchasable", () => {
    expect(src).toMatch(/if \(code\.includes\("order_not_purchasable"\)\)/)
    expect(src).toMatch(/const orderClosed = \(payment\.error \?\? ""\)\.startsWith\("order_not_purchasable"\)/)
    expect(src).toMatch(/for \(const l of orderClosed \? \[\] : group\.lines\)/)
  })
  it("the Stripe supplier transfer is preceded by the fence", () => {
    const pay = readFileSync("lib/auto-order/payment/index.ts", "utf8")
    expect(pay.indexOf("orderFence(args.held.keys)")).toBeGreaterThan(0)
    expect(pay.indexOf("orderFence(args.held.keys)")).toBeLessThan(pay.indexOf("stripe.transfers.create"))
  })
})

describe("W6 — a grouped purchase refused because ONE line is closed: the paid siblings go to ops", () => {
  const row = (id: string, status: string, paymentSettlementStatus: string) => ({ id, status, paymentSettlementStatus })
  it("returns only the lines still purchasable (sorted); closed / disputed / unpaid / missing lines are excluded", async () => {
    const { purchasableLinesOfRefusedPurchase } = await import("@/lib/supplier-purchase/order-fence")
    const rows = [
      row("b_paid", "paid", "PAID"),
      row("a_refunded", "refunded", "REFUNDED"),
      row("c_paid", "paid", "PAID"),
      row("d_dispute", "disputed", "PAID"),
    ]
    expect(purchasableLinesOfRefusedPurchase(["b_paid", "a_refunded", "c_paid", "d_dispute", "e_missing"], rows)).toEqual(["b_paid", "c_paid"])
  })
  it("every line closed → nobody is sent to ops (the refund flow owns them all)", async () => {
    const { purchasableLinesOfRefusedPurchase } = await import("@/lib/supplier-purchase/order-fence")
    expect(purchasableLinesOfRefusedPurchase(["x", "y"], [row("x", "refunded", "REFUNDED"), row("y", "cancelled", "CANCELLED")])).toEqual([])
  })
  it("engine: both refusal points (claim and Stripe transfer fence) call sendPaidSiblingsToOps, which only marks MANUAL_REQUIRED", () => {
    const src = readFileSync("lib/auto-order/engine.ts", "utf8")
    const claimRefusal = src.indexOf('logAutoOrder("order_closed_before_purchase"')
    expect(src.indexOf("await sendPaidSiblingsToOps(group, code, batch.id, group.providerId)")).toBeGreaterThan(claimRefusal)
    expect(src).toMatch(/if \(orderClosed\) await sendPaidSiblingsToOps\(/)
    const fn = src.slice(src.indexOf("async function sendPaidSiblingsToOps"))
    expect(fn).toContain('fulfillmentStatus: "MANUAL_REQUIRED"')
    expect(fn).not.toMatch(/executeSupplierPayment|dispatchPlaceSupplierOrder|beginSupplierPurchase/) // never re-buys
    expect(fn).toContain("if (ids.length < 2) return") // a single-line purchase has no sibling
  })
})
