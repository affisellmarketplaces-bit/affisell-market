import { describe, expect, it } from "vitest"

import { writeOrderShipment, type ShipmentSnapshot } from "@/lib/orders/guarded-shipment-write.server"

import { fakeOrderDb, type Row } from "./helpers/order-where-eval"

const T0 = new Date("2026-12-01T10:00:00Z")

function order(over: Partial<Row> = {}): Row {
  return {
    id: "o1",
    status: "paid",
    paymentSettlementStatus: "PAID",
    shippedAt: null,
    trackingNumber: null,
    trackingCarrier: null,
    fulfillmentStatus: "ORDERED",
    fulfilledAt: null,
    autodsStatus: null,
    ...over,
  }
}
const snap = (r: Row): ShipmentSnapshot => ({
  status: r.status as string,
  paymentSettlementStatus: r.paymentSettlementStatus as string,
  shippedAt: (r.shippedAt as Date | null) ?? null,
  trackingNumber: (r.trackingNumber as string | null) ?? null,
})
const ship = (r: Row, over: Partial<Parameters<typeof writeOrderShipment>[1]> = {}) => ({
  orderId: "o1",
  snapshot: snap(r),
  isShipEvent: true,
  facts: { fulfillmentStatus: "SHIPPED" as const, trackingNumber: "TRK1", trackingCarrier: "UPS" },
  tracking: { trackingNumber: "TRK1", trackingCarrier: "UPS" },
  now: T0,
  ...over,
})

describe("writeOrderShipment — normal path and idempotence", () => {
  it("open paid order: shipped, first shipment claimed once", async () => {
    const r = order()
    const db = fakeOrderDb([r])
    expect(await writeOrderShipment(db, ship(r))).toEqual({ kind: "shipped", first: true })
    expect(r).toMatchObject({ status: "shipped", shippedAt: T0, trackingNumber: "TRK1", fulfillmentStatus: "SHIPPED" })
    // Same event delivered again (fresh snapshot): applied, NOT first → no second e-mail.
    expect(await writeOrderShipment(db, ship(r, { now: new Date("2026-12-02T00:00:00Z") }))).toEqual({ kind: "shipped", first: false })
    expect(r.shippedAt).toEqual(T0)
  })

  it("two concurrent deliveries with the same stale snapshot: exactly one wins the first-shipment claim", async () => {
    const r = order()
    const db = fakeOrderDb([r])
    const stale = snap(r)
    const [a, b] = await Promise.all([writeOrderShipment(db, ship(r, { snapshot: stale })), writeOrderShipment(db, ship(r, { snapshot: stale }))])
    expect([a, b].filter((o) => o.kind === "shipped" && o.first)).toHaveLength(1)
    expect([a, b].every((o) => o.kind === "shipped")).toBe(true)
  })

  it("firstShipmentData is written only by the winner of the claim", async () => {
    const r = order({ autodsShippedEmailSentAt: null })
    const db = fakeOrderDb([r])
    await writeOrderShipment(db, ship(r, { firstShipmentData: { autodsShippedEmailSentAt: T0 } }))
    const later = new Date("2026-12-03T00:00:00Z")
    await writeOrderShipment(db, ship(r, { firstShipmentData: { autodsShippedEmailSentAt: later } }))
    expect(r.autodsShippedEmailSentAt).toEqual(T0)
  })

  it("an intermediate partner status writes facts only (no status, no dates)", async () => {
    const r = order()
    const db = fakeOrderDb([r])
    const out = await writeOrderShipment(db, ship(r, { isShipEvent: false, facts: { fulfillmentStatus: "ORDERED" } }))
    expect(out).toEqual({ kind: "facts_recorded", first: false, reason: "not_ship_event", trackingFirst: false })
    expect(r).toMatchObject({ status: "paid", shippedAt: null })
  })

  it("tracking number before shipment: the first number is claimed once, even by concurrent deliveries", async () => {
    const r = order()
    const db = fakeOrderDb([r])
    const stale = snap(r)
    const outs = await Promise.all(
      [1, 2, 3].map(() => writeOrderShipment(db, ship(r, { snapshot: stale, isShipEvent: false, facts: { fulfillmentStatus: "ORDERED", trackingNumber: "TRK1" } }))),
    )
    expect(outs.filter((o) => o.kind === "facts_recorded" && o.trackingFirst)).toHaveLength(1)
    expect(r).toMatchObject({ trackingNumber: "TRK1", status: "paid", shippedAt: null })
  })
})

describe("writeOrderShipment — refused states never change money signals", () => {
  for (const [status, settlement] of [
    ["refunded", "PAID"],
    ["cancelled", "PENDING"],
    ["Refunded", "REFUNDED"],
    ["shipped", "REFUND_PENDING_CLAWBACK"],
    ["paid", "CANCELLED"],
  ] as const) {
    it(`closed order ${status}/${settlement}: refused, status/dates untouched, tracking kept if none, partner facts kept`, async () => {
      const r = order({ status, paymentSettlementStatus: settlement })
      const db = fakeOrderDb([r])
      const out = await writeOrderShipment(db, ship(r, { alwaysData: { autodsStatus: "SHIPPED" } }))
      expect(out).toEqual({ kind: "refused", reason: "order_closed", trackingKept: true })
      expect(r).toMatchObject({ status, paymentSettlementStatus: settlement, shippedAt: null, fulfillmentStatus: "ORDERED", trackingNumber: "TRK1", autodsStatus: "SHIPPED" })
    })
  }

  it("closed order that already has a tracking number: the number is never replaced", async () => {
    const r = order({ status: "refunded", trackingNumber: "OLD" })
    const db = fakeOrderDb([r])
    expect(await writeOrderShipment(db, ship(r))).toEqual({ kind: "refused", reason: "order_closed", trackingKept: false })
    expect(r.trackingNumber).toBe("OLD")
  })

  it("never-paid order: refused (an unpaid order never looks shipped)", async () => {
    const r = order({ status: "pending_payment", paymentSettlementStatus: "PENDING" })
    const db = fakeOrderDb([r])
    expect((await writeOrderShipment(db, ship(r))).kind).toBe("refused")
    expect(r).toMatchObject({ status: "pending_payment", shippedAt: null })
  })
})

describe("writeOrderShipment — races (a money event lands between the read and the write)", () => {
  it("refund lands before the write: nothing that matters is written, order stays refunded", async () => {
    const r = order()
    const db = fakeOrderDb([r], (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { status: "refunded" })
    })
    const out = await writeOrderShipment(db, ship(r))
    expect(out).toEqual({ kind: "refused", reason: "closed_meanwhile", trackingKept: true })
    expect(r).toMatchObject({ status: "refunded", shippedAt: null, fulfillmentStatus: "ORDERED" })
  })

  it("charge.refunded settlement lands before the write: same", async () => {
    const r = order({ status: "preparing" })
    const db = fakeOrderDb([r], (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { paymentSettlementStatus: "REFUND_PENDING_CLAWBACK" })
    })
    expect((await writeOrderShipment(db, ship(r))).kind).toBe("refused")
    expect(r.status).toBe("preparing")
  })

  it("dispute opens before the write: shipment facts recorded, \"disputed\" kept (G7)", async () => {
    const r = order()
    const db = fakeOrderDb([r], (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { status: "disputed" })
    })
    const out = await writeOrderShipment(db, ship(r))
    expect(out).toEqual({ kind: "facts_recorded", first: true, reason: "status_moved" })
    expect(r).toMatchObject({ status: "disputed", shippedAt: T0, trackingNumber: "TRK1" })
  })

  it("dispute already open at read time: facts recorded, status kept", async () => {
    const r = order({ status: "disputed" })
    const db = fakeOrderDb([r])
    expect(await writeOrderShipment(db, ship(r))).toEqual({ kind: "facts_recorded", first: true, reason: "dispute_open" })
    expect(r.status).toBe("disputed")
  })

  it("completed order: a late partner SHIPPED never moves it back", async () => {
    const r = order({ status: "completed", shippedAt: T0 })
    const db = fakeOrderDb([r])
    expect(await writeOrderShipment(db, ship(r))).toEqual({ kind: "facts_recorded", first: false, reason: "status_kept" })
    expect(r.status).toBe("completed")
  })

  it("cancellation lands while an intermediate status is written: refused", async () => {
    const r = order()
    const db = fakeOrderDb([r], (i, rows) => {
      if (i === 0) Object.assign(rows[0]!, { status: "cancelled", paymentSettlementStatus: "CANCELLED" })
    })
    const out = await writeOrderShipment(db, ship(r, { isShipEvent: false, facts: { fulfillmentStatus: "ORDERED" } }))
    expect(out.kind).toBe("refused")
  })
})

describe("writeOrderShipment — progressGuard (late / out-of-order events decided in the statement)", () => {
  const progressed = { fulfillmentStatus: { notIn: ["DELIVERED" as const] } }
  it("DELIVERED and a late SHIPPED read the same snapshot and race: the order never goes back to SHIPPED", async () => {
    const r = order({ fulfillmentStatus: "ORDERED" })
    const db = fakeOrderDb([r])
    const stale = snap(r)
    const [d, sOut] = await Promise.all([
      writeOrderShipment(db, ship(r, { snapshot: stale, facts: { fulfillmentStatus: "DELIVERED" as const, trackingNumber: "TRK1" } })),
      writeOrderShipment(db, ship(r, { snapshot: stale, progressGuard: progressed, alwaysData: { autodsStatus: "SHIPPED" } })),
    ])
    expect(r.fulfillmentStatus).toBe("DELIVERED")
    expect([d.kind, sOut.kind]).toEqual(["shipped", "stale"])
  })

  it("without a guard the same race regresses (what the guard prevents)", async () => {
    const r = order({ fulfillmentStatus: "ORDERED" })
    const db = fakeOrderDb([r])
    const stale = snap(r)
    await Promise.all([
      writeOrderShipment(db, ship(r, { snapshot: stale, facts: { fulfillmentStatus: "DELIVERED" as const } })),
      writeOrderShipment(db, ship(r, { snapshot: stale })),
    ])
    expect(r.fulfillmentStatus).toBe("SHIPPED")
  })

  it("a progressed order that is ALSO closed is reported closed, not stale (money first)", async () => {
    const r = order({ status: "refunded", fulfillmentStatus: "DELIVERED" })
    const db = fakeOrderDb([r])
    expect((await writeOrderShipment(db, ship(r, { snapshot: { ...snap(r), status: "paid" }, progressGuard: progressed }))).kind).toBe("refused")
  })

  it.each([
    ["read probe (client has count)", true],
    ["no-op update probe (client without count)", false],
  ])("stale writes NOTHING, not even the writer's own mirror fields — %s", async (_label, withCount) => {
    const r = order({ fulfillmentStatus: "DELIVERED", status: "shipped", shippedAt: T0, trackingNumber: "TRK2", autodsStatus: "DELIVERED", autodsTracking: "TRK2" })
    const db = fakeOrderDb([r], undefined, { withCount: withCount as boolean })
    const before = { ...r }
    const out = await writeOrderShipment(db, ship(r, { progressGuard: progressed, alwaysData: { autodsStatus: "SHIPPED", autodsTracking: "TRK1" } }))
    expect(out).toEqual({ kind: "stale", first: false })
    expect(r).toEqual(before) // autodsStatus stays DELIVERED, the newer tracking stays
    const changing = db.calls.filter((c) => c.count > 0 && Object.keys(c.data).some((k) => k !== "id"))
    expect(changing).toEqual([])
    if (withCount) expect(db.calls.every((c) => c.count === 0)).toBe(true) // the probe was a pure read
  })

  it("a stale PROCESSING after SHIPPED does not put the order back in the AutoDS poller's set (autodsStatus untouched)", async () => {
    const r = order({ fulfillmentStatus: "SHIPPED", status: "shipped", shippedAt: T0, autodsStatus: "SHIPPED" })
    const db = fakeOrderDb([r], undefined, { withCount: true })
    const out = await writeOrderShipment(db, ship(r, { isShipEvent: false, facts: { fulfillmentStatus: "ORDERED" }, progressGuard: { fulfillmentStatus: { notIn: ["SHIPPED" as const, "DELIVERED" as const] } }, alwaysData: { autodsStatus: "PROCESSING" } }))
    expect(out.kind).toBe("stale")
    expect(["PENDING", "PROCESSING"]).not.toContain(r.autodsStatus)
  })

  it("a REFUSED (closed) order still keeps the writer's facts — only stale writes nothing", async () => {
    const r = order({ status: "refunded", fulfillmentStatus: "DELIVERED", autodsStatus: "DELIVERED" })
    const db = fakeOrderDb([r], undefined, { withCount: true })
    const out = await writeOrderShipment(db, ship(r, { progressGuard: progressed, alwaysData: { autodsStatus: "SHIPPED" } }))
    expect(out.kind).toBe("refused")
    expect(r.autodsStatus).toBe("SHIPPED")
  })
})
