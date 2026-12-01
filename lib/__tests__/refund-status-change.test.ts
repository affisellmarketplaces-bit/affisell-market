import { beforeEach, describe, expect, it, vi } from "vitest"

const db = vi.hoisted(() => ({
  recorded: new Map<string, { orderId: string; amountCents: number }>(),
  reversals: [] as Array<{ stripeRefundId: string; role: string; stripeTransferId: string; amountCents: number; status: string }>,
  admins: [{ id: "admin_1" }, { id: "admin_2" }],
  notifications: [] as Array<{ userId: string; type: string; message: string; orderId: string | null }>,
  writes: 0,
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    orderStripeRefund: {
      findUnique: vi.fn(async ({ where }: { where: { stripeRefundId: string } }) => db.recorded.get(where.stripeRefundId) ?? null),
      delete: vi.fn(async () => {
        db.writes++
      }),
      update: vi.fn(async () => {
        db.writes++
      }),
    },
    transferReversal: {
      findMany: vi.fn(async ({ where }: { where: { stripeRefundId: string } }) =>
        db.reversals.filter((r) => r.stripeRefundId === where.stripeRefundId),
      ),
    },
    user: { findMany: vi.fn(async () => db.admins) },
    notification: {
      findFirst: vi.fn(async ({ where }: { where: { userId: string; type: string; message: { contains: string } } }) =>
        db.notifications.find((n) => n.userId === where.userId && n.type === where.type && n.message.includes(where.message.contains)) ??
        null,
      ),
      create: vi.fn(async ({ data }: { data: { userId: string; type: string; message: string; orderId: string | null } }) => {
        db.notifications.push(data)
        return data
      }),
    },
  },
}))

import {
  handleStripeRefundStatusChange,
  planRefundFailureReview,
  REFUND_FAILED_REVIEW_NOTIF,
} from "@/lib/stripe-refund-status-change"

const refund = (id: string, status: string, amount = 3000) => ({ id, status, amount }) as never

beforeEach(() => {
  db.recorded = new Map([["re_1", { orderId: "ord_1", amountCents: 3000 }]])
  db.reversals = [
    { stripeRefundId: "re_1", role: "SUPPLIER", stripeTransferId: "tr_s", amountCents: 1750, status: "SUCCESS" },
    { stripeRefundId: "re_1", role: "AFFILIATE", stripeTransferId: "tr_a", amountCents: 600, status: "SUCCESS" },
    { stripeRefundId: "re_1", role: "AFFILIATE", stripeTransferId: "tr_a2", amountCents: 999, status: "FAILED" },
    { stripeRefundId: "re_other", role: "SUPPLIER", stripeTransferId: "tr_x", amountCents: 50, status: "SUCCESS" },
  ]
  db.notifications = []
  db.writes = 0
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("refund failure review (pure)", () => {
  it("still outstanding (succeeded / pending / requires_action / unknown) → ignore", () => {
    for (const s of ["succeeded", "pending", "requires_action", null, "new_status"]) {
      expect(
        planRefundFailureReview({ refundId: "re_1", refundStatus: s, refundAmountCents: 1, recorded: { orderId: "o", amountCents: 1 }, reversals: [] }),
      ).toEqual({ action: "ignore", reason: "still_outstanding" })
    }
  })

  it("failed but never recorded (the recording filter skipped it) → ignore: nothing was done for it", () => {
    expect(planRefundFailureReview({ refundId: "re_9", refundStatus: "failed", refundAmountCents: 1, recorded: null, reversals: [] })).toEqual({
      action: "ignore",
      reason: "not_recorded",
    })
  })

  it("failed after recording → alert with what was already taken back, per role (FAILED reversals do not count)", () => {
    const plan = planRefundFailureReview({
      refundId: "re_1",
      refundStatus: "failed",
      refundAmountCents: 3000,
      recorded: { orderId: "ord_1", amountCents: 3000 },
      reversals: db.reversals.filter((r) => r.stripeRefundId === "re_1"),
    })
    expect(plan).toMatchObject({
      action: "alert",
      orderId: "ord_1",
      reversedByRole: { SUPPLIER: 1750, AFFILIATE: 600 },
      reversedTotalCents: 2350,
    })
    if (plan.action === "alert") {
      expect(plan.message).toMatch(/Aucune restauration automatique/)
      expect(plan.message).toMatch(/SUPPLIER 17\.50 €, AFFILIATE 6\.00 €/)
    }
  })
})

describe("charge.refund.updated handler", () => {
  it("canceled after recording → one notification per admin, nothing restored, nothing rewritten", async () => {
    const plan = await handleStripeRefundStatusChange(refund("re_1", "canceled"))
    expect(plan.action).toBe("alert")
    expect(db.notifications).toHaveLength(2)
    expect(db.notifications.every((n) => n.type === REFUND_FAILED_REVIEW_NOTIF && n.orderId === "ord_1")).toBe(true)
    expect(db.writes).toBe(0) // the refund row is NOT deleted / changed: a person decides
  })

  it("a redelivered event does not alert twice", async () => {
    await handleStripeRefundStatusChange(refund("re_1", "failed"))
    await handleStripeRefundStatusChange(refund("re_1", "failed"))
    expect(db.notifications).toHaveLength(2)
  })

  it("an update that is still a live refund (pending → succeeded) does nothing", async () => {
    const plan = await handleStripeRefundStatusChange(refund("re_1", "succeeded"))
    expect(plan).toEqual({ action: "ignore", reason: "still_outstanding" })
    expect(db.notifications).toHaveLength(0)
  })

  it("a failed refund we never recorded does nothing", async () => {
    const plan = await handleStripeRefundStatusChange(refund("re_unknown", "failed"))
    expect(plan).toEqual({ action: "ignore", reason: "not_recorded" })
    expect(db.notifications).toHaveLength(0)
  })

  it("the handler module never calls Stripe and never creates a transfer (source check)", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync("lib/stripe-refund-status-change.ts", "utf8").replace(/\/\*[\s\S]*?\*\//g, "")
    expect(src).not.toMatch(/getStripeClient|transfers\.|refunds\.create|\.delete\(|\.update\(/)
  })
})
