import { createHmac } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Supplier tracking webhook (blind dropship) — regression + session A's review (B1, B2), 2026-12-01.
 *
 * The HMAC covers the body only (no timestamp): retries and replays reach the handler. Before: status "shipped" was
 * written whatever the order's state, and the buyer was notified on every delivery. Now ONE conditional write decides:
 * allow-list paid | fulfilling | shipped(correction), and "not already shipped with this number" — atomically.
 *
 * The database model below evaluates the route's real `where` (OR / in / not / null, Prisma semantics: `not` never
 * matches NULL) and applies a write in one step, like a row-locked UPDATE. Reads are slowed down so that two
 * concurrent deliveries both read BEFORE either writes — the race a read-then-write check loses.
 * Real PostgreSQL proof of the same predicate under two concurrent sessions: scripts/sql/test-supplier-tracking-race.sh
 */
const SECRET = "s3cret"
type Row = { status: string; trackingNumber: string | null; trackingCarrier: string | null }
type Where = Record<string, unknown>

const db = vi.hoisted(() => ({
  order: { status: "paid", trackingNumber: null, trackingCarrier: null } as Row,
  notifications: 0,
  emails: 0,
}))

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === "id") return true
    if (k === "OR") return (cond as Where[]).some((w) => matches(row, w))
    if (k === "AND") return (cond as Where[]).every((w) => matches(row, w))
    const v = row[k as keyof Row]
    if (cond === null) return v === null
    if (typeof cond === "string") return v === cond
    const c = cond as { in?: string[]; notIn?: string[]; not?: string }
    if (c.in) return v !== null && c.in.includes(v)
    if (c.notIn) return v !== null && !c.notIn.includes(v)
    if ("not" in c) return v !== null && v !== c.not // Prisma: `not` excludes NULL
    throw new Error(`unsupported filter ${k}`)
  })
}
const tick = () => new Promise((r) => setTimeout(r, 5))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    blindDropshipSupplier: { findUnique: vi.fn(async () => ({ id: "sup1", config: { webhookSecret: "s3cret" } })) },
    blindDropshipOrderItem: {
      findFirst: vi.fn(async () => ({ blindDropshipOrderId: "bo1", order: { id: "bo1", customerEmail: "b@x.test", buyerUserId: "u1" } })),
    },
    blindDropshipOrder: {
      findUnique: vi.fn(async () => {
        const snapshot = { ...db.order }
        await tick() // slow read: concurrent deliveries all read before anyone writes
        return snapshot
      }),
      updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<Row> }) => {
        if (!matches(db.order, where)) return { count: 0 } // evaluated and applied in one step (row lock)
        Object.assign(db.order, data)
        return { count: 1 }
      }),
      update: vi.fn(async ({ data }: { data: Partial<Row> }) => Object.assign(db.order, data)),
    },
    notification: { create: vi.fn(async () => (db.notifications++, {})) },
  },
}))
vi.mock("@/lib/blind-dropship-shipped-email", () => ({ sendBlindDropshipShippedEmail: vi.fn(async () => (db.emails++, { ok: true })) }))

beforeAll(async () => {
  await import("@/app/api/webhooks/supplier/tracking/route") // cold import of the route graph, outside the timed tests
}, 60_000)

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

describe("supplier tracking webhook — idempotence (B2: atomic, not read-then-write)", () => {
  it("first push ships and notifies once; the same push replayed 3 times notifies nobody again", async () => {
    expect((await push(ship)).status).toBe(200)
    for (let i = 0; i < 3; i++) expect(await (await push(ship)).json()).toEqual({ ok: true, idempotent: true })
    expect(db.order.status).toBe("shipped")
    expect([db.notifications, db.emails]).toEqual([1, 1])
  })

  it("5 IDENTICAL deliveries at the same time → exactly one notification and one e-mail", async () => {
    const res = await Promise.all(Array.from({ length: 5 }, () => push(ship)))
    expect(res.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200])
    expect([db.notifications, db.emails]).toEqual([1, 1])
  })

  it("a replay after a restart (fresh module state) is still idempotent: the decision lives in the database row", async () => {
    await push(ship)
    vi.resetModules()
    expect(await (await push(ship)).json()).toEqual({ ok: true, idempotent: true })
    expect(db.notifications).toBe(1)
  })

  it("a corrected tracking number or carrier is applied and notified", async () => {
    await push(ship)
    await push({ ...ship, tracking_number: "TRK2" })
    await push({ ...ship, tracking_number: "TRK2", tracking_carrier: "DHL" })
    expect(db.order).toEqual({ status: "shipped", trackingNumber: "TRK2", trackingCarrier: "DHL" })
    expect(db.notifications).toBe(3)
  })

  it("an order already 'shipped' with NO tracking number recorded is completed (NULL is handled explicitly)", async () => {
    db.order = { status: "shipped", trackingNumber: null, trackingCarrier: null }
    expect((await push(ship)).status).toBe(200)
    expect(db.order.trackingNumber).toBe("TRK1")
  })
})

describe("supplier tracking webhook — allow-list (B1: paid | fulfilling | shipped only)", () => {
  it.each(["paid", "fulfilling"])("%s → shipped", async (status) => {
    db.order.status = status
    expect((await push(ship)).status).toBe(200)
    expect(db.order.status).toBe("shipped")
  })

  it.each(["pending_payment", "refunded", "cancelled", "failed", "awaiting_manual_payment", "some_future_status", ""])(
    "%s → 409, untouched, nobody notified",
    async (status) => {
      db.order.status = status
      const res = await push(ship)
      expect(res.status).toBe(409)
      expect(db.order).toEqual({ status, trackingNumber: null, trackingCarrier: null })
      expect([db.notifications, db.emails]).toEqual([0, 0])
    },
  )
})

describe("coherence with #68 (session A) — same business rule for blind orders", () => {
  const modulePath = join(__dirname, "..", "orders", "fulfillment-transition.ts")
  it.skipIf(!existsSync(modulePath))("every status: this route ships ⇔ decideBlindTrackingWrite says apply", async () => {
    const mod = (await import(/* @vite-ignore */ modulePath)) as {
      decideBlindTrackingWrite: (s: string) => { kind: string }
    }
    const statuses = ["paid", "fulfilling", "shipped", "pending_payment", "refunded", "cancelled", "canceled", "failed", "awaiting_manual_payment", "x", ""]
    for (const status of statuses) {
      db.order = { status, trackingNumber: status === "shipped" ? "OLD" : null, trackingCarrier: "UPS" }
      db.notifications = 0
      const shipped = (await push(ship)).status === 200 && db.notifications === 1
      expect(shipped, status).toBe(mod.decideBlindTrackingWrite(status).kind === "apply")
    }
  })
})
