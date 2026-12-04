import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const s = vi.hoisted(() => ({
  eligible: 0,
  stale: 0,
  cancelled: [] as string[],
  alerts: [] as string[],
  findWhere: null as unknown,
  /** Rows of the scan window, in deadline order; null = the default list built from `eligible`. */
  rows: null as null | Array<Record<string, unknown>>,
  pages: 0,
  budgetLeft: null as null | number,
  retryCands: [] as Array<Record<string, unknown>>,
  refundCalls: [] as string[],
}))

const DAY = 24 * 3600 * 1000
const row = (id: string, deadlineAgoMs: number) => {
  const deadline = new Date(Date.now() - deadlineAgoMs)
  return { id, shipDeadlineAt: deadline, paidAt: null, createdAt: deadline, trackingNumber: null, shipExtensions: [], fulfillmentMessages: [] }
}

vi.mock("@/lib/orders/ship-extension-actions", () => ({ expireStaleShipExtensions: vi.fn(async () => 0) }))
vi.mock("@/lib/orders/auto-cancel-ship-sla-breach", () => ({
  autoCancelMarketplaceOrderShipSlaBreach: vi.fn(async (id: string) => {
    if (s.budgetLeft !== null) {
      if (s.budgetLeft <= 0) return { ok: false, orderId: id, skipped: "budget_exhausted" }
      s.budgetLeft--
    }
    s.cancelled.push(id)
    return { ok: true, orderId: id }
  }),
}))
vi.mock("@/lib/marketplace-refund-pipeline", () => ({
  initiateMarketplaceRefundPipeline: vi.fn(async ({ orderId }: { orderId: string }) => {
    s.refundCalls.push(orderId)
    return { ok: true, stripeRefundId: "re_" + orderId }
  }),
}))
vi.mock("@/lib/ops-webhook", () => ({ opsWebhookAlert: vi.fn(async (t: string) => void s.alerts.push(t)) }))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      count: vi.fn(async () => s.stale),
      update: vi.fn(async () => ({})),
      findMany: vi.fn(async (args: { where: Record<string, unknown>; take?: number; cursor?: { id: string } }) => {
        if (args.where.autoCancelledAt) return s.retryCands
        s.findWhere = args.where
        if (s.rows) {
          s.pages++
          const start = args.cursor ? s.rows.findIndex((r) => r.id === args.cursor!.id) + 1 : 0
          return s.rows.slice(start, start + (args.take ?? 1000))
        }
        // breached 1 day after deadline + grace: plainly eligible
        const deadline = new Date(Date.now() - (3 + 1) * 24 * 3600 * 1000)
        return Array.from({ length: s.eligible }, (_, i) => ({
          id: `o${i}`,
          shipDeadlineAt: deadline,
          paidAt: null,
          createdAt: deadline,
          trackingNumber: null,
          shipExtensions: [],
          fulfillmentMessages: [],
        }))
      }),
    },
  },
}))

import { runEnforceSupplierShipSlaCron, SHIP_SLA_MAX_AUTO_CANCELS_PER_RUN } from "@/lib/cron/enforce-supplier-ship-sla"

describe("R12 — Ship Pulse cron guards", () => {
  beforeEach(() => {
    s.eligible = 0
    s.stale = 0
    s.cancelled = []
    s.alerts = []
    s.rows = null
    s.pages = 0
    s.budgetLeft = null
    s.retryCands = []
    s.refundCalls = []
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-12-03T14:10:00Z"))
  })
  afterEach(() => vi.useRealTimers())

  it("a normal run cancels the eligible orders and alerts nobody", async () => {
    s.eligible = 3
    const r = await runEnforceSupplierShipSlaCron(40)
    expect(r.cancelled).toBe(3)
    expect(r.heldByBreaker).toBe(0)
    expect(s.alerts).toEqual([])
  })

  it("circuit breaker: a wave of 25 eligible orders cancels at most 10 and alerts at once", async () => {
    s.eligible = 25
    const r = await runEnforceSupplierShipSlaCron(40)
    expect(s.cancelled).toHaveLength(SHIP_SLA_MAX_AUTO_CANCELS_PER_RUN)
    expect(r.heldByBreaker).toBe(25 - SHIP_SLA_MAX_AUTO_CANCELS_PER_RUN)
    expect(s.alerts).toHaveLength(1)
  })

  it("the stale backlog is never fetched as candidates (scan window) and is reported once a day, not every run", async () => {
    s.stale = 71
    const r = await runEnforceSupplierShipSlaCron(40)
    expect(r.staleBacklog).toBe(71)
    expect(JSON.stringify(s.findWhere)).toContain("gte")
    expect(s.alerts).toEqual([]) // 14:10 UTC: no digest
    vi.setSystemTime(new Date("2026-12-04T08:05:00Z"))
    await runEnforceSupplierShipSlaCron(40)
    expect(s.alerts).toHaveLength(1)
    expect(s.alerts[0]).toContain("71")
  })

  it("the daily digest goes out once: 08:05 UTC yes, 08:35 UTC no (the cron runs every 30 min)", async () => {
    s.stale = 5
    vi.setSystemTime(new Date("2026-12-04T08:05:00Z"))
    await runEnforceSupplierShipSlaCron(40)
    vi.setSystemTime(new Date("2026-12-04T08:35:00Z"))
    await runEnforceSupplierShipSlaCron(40)
    expect(s.alerts).toHaveLength(1)
  })

  it("head-of-line inside the window: 450 stale-but-in-window orders do not hide 3 fresh breaches (paged scan)", async () => {
    // Deadline 20 days ago (> grace 3 d + 7 d lateness, < scan window): stale_breach_needs_review, sorted first.
    s.rows = [
      ...Array.from({ length: 450 }, (_, i) => row(`stale${String(i).padStart(3, "0")}`, 20 * DAY)),
      ...["fresh1", "fresh2", "fresh3"].map((id) => row(id, 4 * DAY)),
    ]
    const r = await runEnforceSupplierShipSlaCron(40)
    expect(s.cancelled).toEqual(["fresh1", "fresh2", "fresh3"])
    expect(r.staleForReview).toHaveLength(450)
    expect(s.pages).toBe(3)
    expect(r.scannedRows).toBe(453)
  })

  it("the cap is shared with concurrent runs: when the global budget is used, the run stops and counts the rest as held", async () => {
    s.eligible = 8
    s.budgetLeft = 3
    const r = await runEnforceSupplierShipSlaCron(40)
    expect(s.cancelled).toHaveLength(3)
    expect(r.heldByBreaker).toBe(5)
  })

  it("an auto-cancelled order whose refund failed is retried by the next run; still failing after 24 h → digest", async () => {
    vi.setSystemTime(new Date("2026-12-04T08:10:00Z"))
    const fe = [{ source: "ship_sla_auto_cancel", refunded: false, refundError: "timeout" }]
    s.retryCands = [
      { id: "r1", autoCancelledAt: new Date(Date.now() - 2 * 3600 * 1000), fulfillmentErrors: fe },
      { id: "r2", autoCancelledAt: new Date(Date.now() - 30 * 3600 * 1000), fulfillmentErrors: [{ ...fe[0], refundRetries: 12 }] },
    ]
    const r = await runEnforceSupplierShipSlaCron(40)
    expect(s.refundCalls).toEqual(["r1"])
    expect(r.refundRetry.recovered).toEqual(["r1"])
    expect(r.refundRetry.escalate).toEqual(["r2"])
    expect(s.alerts.join("\n")).toContain("r2")
  })
})
