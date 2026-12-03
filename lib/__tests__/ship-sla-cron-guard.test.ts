import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const s = vi.hoisted(() => ({
  eligible: 0,
  stale: 0,
  cancelled: [] as string[],
  alerts: [] as string[],
  findWhere: null as unknown,
}))

vi.mock("@/lib/orders/ship-extension-actions", () => ({ expireStaleShipExtensions: vi.fn(async () => 0) }))
vi.mock("@/lib/orders/auto-cancel-ship-sla-breach", () => ({
  autoCancelMarketplaceOrderShipSlaBreach: vi.fn(async (id: string) => {
    s.cancelled.push(id)
    return { ok: true, orderId: id }
  }),
}))
vi.mock("@/lib/ops-webhook", () => ({ opsWebhookAlert: vi.fn(async (t: string) => void s.alerts.push(t)) }))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      count: vi.fn(async () => s.stale),
      findMany: vi.fn(async (args: { where: unknown }) => {
        s.findWhere = args.where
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
})
