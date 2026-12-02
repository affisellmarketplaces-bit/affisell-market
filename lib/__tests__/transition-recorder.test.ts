import { describe, expect, it } from "vitest"

import { baseOrderRow, createFakeOrderDb } from "./helpers/fake-order-db"
import { writeOrderShipment } from "@/lib/orders/guarded-shipment-write.server"
import { auditJournal } from "@/lib/orders/transition-journal"
import { memoryTransitionSink, recordGuardedTransition } from "@/lib/orders/transition-recorder"

/** Prototype of innovation 1: journal entries produced from what the database really did around a guarded write. */
describe("transition recorder (prototype, no table)", () => {
  const ship = (db: ReturnType<typeof createFakeOrderDb>, now = new Date()) =>
    writeOrderShipment(db.client as never, {
      orderId: "o1",
      snapshot: { status: "paid", paymentSettlementStatus: "PAID", shippedAt: null, trackingNumber: null },
      isShipEvent: true,
      facts: { fulfillmentStatus: "SHIPPED" },
      now,
    })

  it("records a write, then a refused write after a refund — the audit finds no invisible transition", async () => {
    const db = createFakeOrderDb()
    db.seed(baseOrderRow())
    const sink = memoryTransitionSink()
    await recordGuardedTransition(db.client as never, sink, { orderId: "o1", writer: "supplier-route", eventKey: "evt-1", event: { type: "shipped" }, seq: 1 }, () => ship(db))
    expect([...sink.rows.values()][0]).toMatchObject({ outcome: "write", before: { status: "paid" }, after: { status: "shipped", shipped: true } })

    const db2 = createFakeOrderDb()
    db2.seed(baseOrderRow({ status: "refunded", paymentSettlementStatus: "REFUNDED" }))
    const sink2 = memoryTransitionSink()
    const { entry } = await recordGuardedTransition(db2.client as never, sink2, { orderId: "o1", writer: "supplier-route", eventKey: "evt-2", event: { type: "shipped" }, seq: 1 }, () => ship(db2))
    expect(entry).toMatchObject({ outcome: "refuse", reason: "order_closed", after: { status: "refunded", shipped: false } })
    const findings = auditJournal([...sink2.rows.values()], { initial: new Map([["o1", { status: "refunded", paymentSettlementStatus: "REFUNDED", shipped: false }]]) })
    expect(findings.filter((f) => f.kind === "invisible_transition" || f.kind === "financial_incoherence")).toEqual([])
  })

  it("the same source event can never be journaled twice (deterministic record id)", async () => {
    const db = createFakeOrderDb()
    db.seed(baseOrderRow())
    const sink = memoryTransitionSink()
    const args = { orderId: "o1", writer: "w", eventKey: "evt-dup", event: { type: "shipped" } as const, seq: 1 }
    await recordGuardedTransition(db.client as never, sink, args, () => ship(db))
    await expect(recordGuardedTransition(db.client as never, sink, { ...args, seq: 2 }, () => ship(db))).rejects.toThrow(/duplicate transition record/)
  })
})
