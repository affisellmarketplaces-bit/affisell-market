import { createHmac } from "node:crypto"

import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Regression (2026-12-01): the supplier tracking webhook set status "shipped" whatever the order's state and
 * notified the buyer on every delivery. Its HMAC covers the body only (no timestamp), so a supplier retry or a
 * replayed request re-notified the buyer, and a push on an UNPAID order made it "shipped" — after which Stripe's
 * payment confirmation (which requires `pending_payment`) was never applied.
 */
const SECRET = "s3cret"
const db = vi.hoisted(() => ({
  order: { status: "paid", trackingNumber: null as string | null, trackingCarrier: null as string | null },
  notifications: 0,
  emails: 0,
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    blindDropshipSupplier: { findUnique: vi.fn(async () => ({ id: "sup1", config: { webhookSecret: "s3cret" } })) },
    blindDropshipOrderItem: {
      findFirst: vi.fn(async () => ({ blindDropshipOrderId: "bo1", order: { id: "bo1", customerEmail: "b@x.test", buyerUserId: "u1" } })),
    },
    blindDropshipOrder: {
      findUnique: vi.fn(async () => ({ ...db.order })),
      updateMany: vi.fn(async ({ where, data }: { where: { status: { notIn: string[] } }; data: Record<string, string> }) => {
        if (where.status.notIn.includes(db.order.status)) return { count: 0 }
        Object.assign(db.order, data)
        return { count: 1 }
      }),
      update: vi.fn(async ({ data }: { data: Record<string, string> }) => {
        Object.assign(db.order, data) // the OLD code path: unconditional
        return db.order
      }),
    },
    notification: { create: vi.fn(async () => (db.notifications++, {})) },
  },
}))
vi.mock("@/lib/blind-dropship-shipped-email", () => ({ sendBlindDropshipShippedEmail: vi.fn(async () => (db.emails++, { ok: true })) }))

beforeEach(() => {
  db.order = { status: "paid", trackingNumber: null, trackingCarrier: null }
  db.notifications = 0
  db.emails = 0
})

async function push(body: object) {
  const { POST } = await import("@/app/api/webhooks/supplier/tracking/route")
  const raw = JSON.stringify(body)
  const sig = createHmac("sha256", SECRET).update(raw, "utf8").digest("hex")
  const { NextRequest } = await import("next/server")
  return POST(new NextRequest("https://affisell.test/api/webhooks/supplier/tracking?sid=sup1", { method: "POST", body: raw, headers: { "x-signature": sig } }))
}
const ship = { supplier_order_id: "so1", tracking_number: "TRK1", tracking_carrier: "UPS" }

describe("supplier tracking webhook", () => {
  it("first push ships and notifies once; the same push replayed 3 times notifies nobody again", async () => {
    expect((await push(ship)).status).toBe(200)
    for (let i = 0; i < 3; i++) expect(await (await push(ship)).json()).toEqual({ ok: true, idempotent: true })
    expect(db.order.status).toBe("shipped")
    expect([db.notifications, db.emails]).toEqual([1, 1])
  })

  it("a corrected tracking number is applied and notified", async () => {
    await push(ship)
    await push({ ...ship, tracking_number: "TRK2" })
    expect(db.order.trackingNumber).toBe("TRK2")
    expect(db.notifications).toBe(2)
  })

  it.each(["pending_payment", "refunded", "cancelled"])("an order in state %s is never turned into 'shipped'", async (status) => {
    db.order.status = status
    const res = await push(ship)
    expect(res.status).toBe(409)
    expect(db.order.status).toBe(status)
    expect([db.notifications, db.emails]).toEqual([0, 0])
  })
})
