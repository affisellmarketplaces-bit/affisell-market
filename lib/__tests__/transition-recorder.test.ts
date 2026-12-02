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

  it("replay of the same event on the same state = one record (created:false); after the state moved it is a new record", async () => {
    const db = createFakeOrderDb()
    db.seed(baseOrderRow({ status: "refunded", paymentSettlementStatus: "REFUNDED" }))
    const sink = memoryTransitionSink()
    const args = { orderId: "o1", writer: "w", eventKey: "delivery-1", event: { type: "shipped" } as const, seq: 1 }
    const a = await recordGuardedTransition(db.client as never, sink, args, () => ship(db))
    const b = await recordGuardedTransition(db.client as never, sink, { ...args, eventKey: "delivery-2", seq: 2 }, () => ship(db))
    expect([a.created, b.created]).toEqual([true, false])
    expect(a.entry.recordId).toBe("transition:o1:shipped:refunded|REFUNDED")
    expect(sink.rows.size).toBe(1)
  })
})
