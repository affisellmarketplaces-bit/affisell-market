import { describe, expect, it } from "vitest"

import { decideMarketplaceShipmentWrite } from "@/lib/orders/fulfillment-transition"
import {
  isClosed,
  isUnpaid,
  replayJournal,
  transitionBlind,
  transitionOrder,
  type BlindEvent,
  type OrderEvent,
  type OrderState,
  type TransitionRecord,
} from "@/lib/orders/order-state-machine"
import {
  isOrderClosedForPayout,
  settlementAfterSchedule,
  settlementAfterTransfersSucceeded,
  statusAfterPaymentConfirmed,
} from "@/lib/orders/payment-state"

const STATUSES = [
  "", "pending", "pending_payment", "Paid", "paid", "preparing", "shipped", "SHIPPED", "delivered", "completed",
  "returned", "disputed", "refunded", "Refunded", "cancelled", "canceled", "weird_status",
]
const SETTLEMENTS = ["", "PENDING", "PAID", "SETTLED", "PARTIALLY_REFUNDED", "REFUNDED", "REFUND_PENDING_CLAWBACK", "CANCELLED"]
const GRID: OrderState[] = STATUSES.flatMap((status) => SETTLEMENTS.map((paymentSettlementStatus) => ({ status, paymentSettlementStatus })))

const EVENTS: OrderEvent[] = [
  { type: "payment_confirmed" },
  { type: "fulfilment_started" },
  { type: "shipped" },
  { type: "delivered" },
  { type: "delivery_confirmed" },
  { type: "transfers_settled" },
  { type: "refund_partial" },
  { type: "refund_full", clawbackComplete: true },
  { type: "refund_full", clawbackComplete: false },
  { type: "clawback_completed" },
  { type: "refund_failed" },
  { type: "dispute_opened" },
  { type: "dispute_won" },
  { type: "dispute_lost", clawbackComplete: true },
  { type: "dispute_lost", clawbackComplete: false },
  { type: "cancelled" },
]

describe("COMPATIBILITY — the machine decides exactly like the existing helpers on every state", () => {
  it("isClosed ≡ isOrderClosedForPayout", () => {
    for (const s of GRID) expect(isClosed(s), JSON.stringify(s)).toBe(isOrderClosedForPayout(s))
  })

  it("shipped ≡ decideMarketplaceShipmentWrite (#68) on every real state (settlement is non-null, default PENDING)", () => {
    for (const s of GRID.filter((x) => x.paymentSettlementStatus !== "")) {
      const d = decideMarketplaceShipmentWrite(s)
      const t = transitionOrder(s, { type: "shipped" })
      if (d.kind === "refuse") expect(t.outcome, JSON.stringify(s)).toBe("refuse")
      else if (d.kind === "keep_status") expect(t.next.status).toBe(s.status)
      else expect(t.next.status.toLowerCase(), JSON.stringify(s)).toMatch(/^(shipped|completed)$/)
    }
  })

  it("payment_confirmed ≡ statusAfterPaymentConfirmed + settlementAfterSchedule on every open order", () => {
    for (const s of GRID.filter((x) => !isOrderClosedForPayout(x))) {
      const t = transitionOrder(s, { type: "payment_confirmed" })
      expect(t.next.status).toBe(statusAfterPaymentConfirmed(s.status))
      expect(t.next.paymentSettlementStatus).toBe(settlementAfterSchedule(s.paymentSettlementStatus))
    }
  })

  it("transfers_settled ≡ settlementAfterTransfersSucceeded — except on a never-paid order, which the machine refuses", () => {
    let differences = 0
    for (const s of GRID) {
      const t = transitionOrder(s, { type: "transfers_settled" })
      if (isUnpaid(s)) {
        expect(t.outcome).toBe("refuse")
        differences += 1
      } else {
        expect(t.next.paymentSettlementStatus).toBe(settlementAfterTransfersSucceeded(s.paymentSettlementStatus))
      }
    }
    expect(differences).toBeGreaterThan(0) // documented, deliberate difference
  })
})

function rng(seed: number) {
  let x = seed >>> 0 || 1
  return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32)
}

describe("GUARANTEES over 20 000 random histories (every start state × random events)", () => {
  const run = (check: (before: OrderState, e: OrderEvent, after: OrderState, everPaid: boolean) => void) => {
    const r = rng(7)
    for (let h = 0; h < 20_000; h += 1) {
      let s = GRID[Math.floor(r() * GRID.length)]!
      let everPaid = !isUnpaid(s)
      for (let i = 0; i < 12; i += 1) {
        const e = EVENTS[Math.floor(r() * EVENTS.length)]!
        const t = transitionOrder(s, e)
        check(s, e, t.next, everPaid)
        if (e.type === "payment_confirmed" && t.outcome !== "refuse") everPaid = true
        s = t.next
      }
    }
  }

  it("G1 — a closed order is never re-opened, by any event", () => {
    run((before, e, after) => {
      if (isClosed(before)) expect(isClosed(after), `${JSON.stringify(before)} --${e.type}--> ${JSON.stringify(after)}`).toBe(true)
    })
  })

  it("G2 — an order never paid is never preparing / shipped / completed, never PAID / SETTLED", () => {
    run((_b, e, after, everPaid) => {
      if (everPaid || e.type === "payment_confirmed") return
      expect(["preparing", "shipped", "completed"]).not.toContain(after.status.toLowerCase())
      expect(["PAID", "SETTLED"]).not.toContain(after.paymentSettlementStatus)
    })
  })

  it("G3 — the settlement never goes back from a refund state", () => {
    run((before, e, after) => {
      const b = before.paymentSettlementStatus
      if (b === "REFUNDED" || b === "REFUND_PENDING_CLAWBACK") expect(["PAID", "SETTLED", "PARTIALLY_REFUNDED", "PENDING"]).not.toContain(after.paymentSettlementStatus)
      if (b === "PARTIALLY_REFUNDED") expect(["PAID", "SETTLED", "PENDING"]).not.toContain(after.paymentSettlementStatus)
    })
  })

  it("G4 — fulfilment events never change the settlement", () => {
    run((before, e, after) => {
      if (["fulfilment_started", "shipped", "delivered", "delivery_confirmed"].includes(e.type)) {
        expect(after.paymentSettlementStatus).toBe(before.paymentSettlementStatus)
      }
    })
  })

  it("G5 — a failed refund changes nothing and asks for a person", () => {
    for (const s of GRID) {
      const t = transitionOrder(s, { type: "refund_failed" })
      expect(t).toMatchObject({ outcome: "refuse", requiresHuman: true })
      expect(t.next).toEqual(s)
    }
  })

  it("G6 — every event is idempotent (twice = once)", () => {
    for (const s of GRID) {
      for (const e of EVENTS) {
        const once = transitionOrder(s, e).next
        const twice = transitionOrder(once, e).next
        expect(twice, `${JSON.stringify(s)} ${e.type}`).toEqual(once)
      }
    }
  })

  it("G7 — while disputed, fulfilment never overwrites the status", () => {
    for (const settlement of ["PAID", "SETTLED", "PARTIALLY_REFUNDED"]) {
      for (const type of ["fulfilment_started", "shipped", "delivered", "delivery_confirmed"] as const) {
        expect(transitionOrder({ status: "disputed", paymentSettlementStatus: settlement }, { type }).next.status).toBe("disputed")
      }
    }
  })
})

describe("the #68 incident, as a history", () => {
  it("cancel (paid) → supplier SHIPPED before the refund webhook → refund fails: the order stays closed", () => {
    let s: OrderState = { status: "paid", paymentSettlementStatus: "PAID" }
    s = transitionOrder(s, { type: "cancelled" }).next
    expect(s.status).toBe("refunded")
    const shipped = transitionOrder(s, { type: "shipped" })
    expect(shipped).toMatchObject({ outcome: "refuse", reason: "order_closed", requiresHuman: true })
    const failed = transitionOrder(shipped.next, { type: "refund_failed" })
    expect(isClosed(failed.next)).toBe(true)
  })
})

describe("replayJournal — a recorded history replayed through the machine", () => {
  const rec = (event: OrderEvent, from: [string, string], to: [string, string], source = "test"): TransitionRecord => ({
    at: "2026-12-01T00:00:00Z",
    source,
    event,
    from: { status: from[0], paymentSettlementStatus: from[1] },
    to: { status: to[0], paymentSettlementStatus: to[1] },
  })

  it("a legal history replays clean", () => {
    const r = replayJournal({ status: "pending", paymentSettlementStatus: "PENDING" }, [
      rec({ type: "payment_confirmed" }, ["pending", "PENDING"], ["paid", "PAID"]),
      rec({ type: "shipped" }, ["paid", "PAID"], ["shipped", "PAID"]),
      rec({ type: "transfers_settled" }, ["shipped", "PAID"], ["shipped", "SETTLED"]),
    ])
    expect(r.violations).toEqual([])
    expect(r.final).toMatchObject({ status: "shipped", paymentSettlementStatus: "SETTLED" })
  })

  it("the #68 bug is caught: a writer that re-opened a refunded order", () => {
    const r = replayJournal({ status: "paid", paymentSettlementStatus: "PAID" }, [
      rec({ type: "cancelled" }, ["paid", "PAID"], ["refunded", "PAID"], "notify-order-cancelled"),
      rec({ type: "shipped" }, ["refunded", "PAID"], ["shipped", "PAID"], "webhooks/supplier-order (old)"),
    ])
    expect(r.violations).toHaveLength(1)
    expect(r.violations[0]).toMatchObject({ index: 1, source: "webhooks/supplier-order (old)" })
    expect(r.violations[0]!.problem).toMatch(/refuses \(order_closed\)/)
  })

  it("an unrecorded write between two records is reported", () => {
    const r = replayJournal({ status: "paid", paymentSettlementStatus: "PAID" }, [
      rec({ type: "shipped" }, ["disputed", "PAID"], ["disputed", "PAID"]),
    ])
    expect(r.violations[0]!.problem).toMatch(/unrecorded write/)
  })
})

describe("blind dropship machine", () => {
  const ALL = ["pending_payment", "paid", "fulfilling", "shipped", "failed", "refunded", "awaiting_manual_payment", "weird"]
  const EV: BlindEvent[] = [
    { type: "payment_confirmed" },
    { type: "fulfilment_started" },
    { type: "supplier_payment_blocked" },
    { type: "fulfilment_failed" },
    { type: "tracking_received" },
    { type: "refund_full" },
  ]

  it("tracking: only paid / fulfilling / shipped become shipped; failed and awaiting_manual_payment need a person", () => {
    expect(ALL.filter((s) => transitionBlind(s, { type: "tracking_received" }).nextStatus === "shipped")).toEqual([
      "paid",
      "fulfilling",
      "shipped",
    ])
    expect(transitionBlind("failed", { type: "tracking_received" })).toMatchObject({ outcome: "refuse", requiresHuman: true })
    expect(transitionBlind("awaiting_manual_payment", { type: "tracking_received" })).toMatchObject({ requiresHuman: true })
  })

  it("refunded is absorbing; pending_payment can never be shipped nor refunded", () => {
    for (const e of EV) expect(transitionBlind("refunded", e).nextStatus).toBe("refunded")
    expect(transitionBlind("pending_payment", { type: "tracking_received" }).outcome).toBe("refuse")
    expect(transitionBlind("pending_payment", { type: "refund_full" }).outcome).toBe("refuse")
  })

  it("a supplier not paid stays awaiting_manual_payment when the fulfilment then fails (as blind-dropship-fulfill does)", () => {
    expect(transitionBlind("awaiting_manual_payment", { type: "fulfilment_failed" }).nextStatus).toBe("awaiting_manual_payment")
  })

  it("every blind event is idempotent", () => {
    for (const s of ALL) for (const e of EV) {
      const once = transitionBlind(s, e).nextStatus
      expect(transitionBlind(once, e).nextStatus, `${s} ${e.type}`).toBe(once)
    }
  })
})
