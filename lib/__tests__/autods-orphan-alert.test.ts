import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * A's second review of #76, R3: a SIGNED AutoDS event carrying our id proves an AutoDS order exists. When it cannot be
 * attached (claim resolved "rejected" by hand — re-buyable —, or another AutoDS id already on the order) ops MUST be
 * alerted; it used to be logged as a plain "order_not_found".
 */
const st = vi.hoisted(() => ({
  alerts: [] as string[],
  attach: { attached: false, reason: "claim_not_attachable", claimStatus: "rejected" } as Record<string, unknown>,
  attachCalls: 0,
}))
vi.mock("server-only", () => ({}))
vi.mock("@/lib/prisma", () => ({ prisma: { order: { findUnique: vi.fn(async () => null) } } }))
vi.mock("@/lib/after-response", () => ({ runAfterResponse: async (_l: string, f: () => Promise<unknown>) => void (await f()) }))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: vi.fn(async (t: string) => {
    st.alerts.push(t)
    return { slack: false, discord: false }
  }),
}))
vi.mock("@/lib/autods/attach-orphan-event.server", () => ({
  attachOrphanAutoDsEvent: vi.fn(async () => {
    st.attachCalls += 1
    return st.attach
  }),
}))
vi.mock("@/lib/autods/fulfillment-log", () => ({ logAutoDsFulfillmentEvent: vi.fn(async () => undefined) }))

const { applyAutoDsTrackingUpdate } = await import("@/lib/autods/apply-tracking-update")

const event = (sellSiteOrderId: string | null, allowAttachBySellSiteOrderId: boolean) =>
  applyAutoDsTrackingUpdate({
    payload: { autodsOrderId: "ADS-9", status: "SHIPPED", sellSiteOrderId },
    source: "webhook",
    event: "order.shipped",
    allowAttachBySellSiteOrderId,
  })

beforeEach(() => {
  st.alerts = []
  st.attachCalls = 0
  st.attach = { attached: false, reason: "claim_not_attachable", claimStatus: "rejected" }
})

describe("R3 — signed orphan event that cannot be attached", () => {
  it("claim resolved 'rejected' by hand, then a signed AutoDS event with our id → ops alert naming both ids and the claim state", async () => {
    expect(await event("o1", true)).toMatchObject({ ok: true, skipped: "order_not_found" })
    expect(st.alerts).toHaveLength(1)
    expect(st.alerts[0]).toContain("ADS-9")
    expect(st.alerts[0]).toContain("o1")
    expect(st.alerts[0]).toContain("claim rejected")
  })

  it("C7: key blocked because AutoDS held an order WITHOUT reservation → ops alert 'WITHOUT a reservation', exactly one", async () => {
    st.attach = { attached: false, reason: "order_not_attachable", blockedWithoutReservation: true, claimStatus: "placed" }
    await event("o1", true)
    expect(st.alerts).toHaveLength(1)
    expect(st.alerts[0]).toContain("WITHOUT a reservation")
    expect(st.alerts[0]).toContain("blocked")
  })

  it("order already carrying another AutoDS id → alert too", async () => {
    st.attach = { attached: false, reason: "order_not_attachable", claimStatus: "uncertain" }
    await event("o1", true)
    expect(st.alerts[0]).toContain("order_not_attachable")
  })

  it("UNSIGNED event: no attachment attempted, no alert (an unsigned body proves nothing)", async () => {
    await event("o1", false)
    expect(st.attachCalls).toBe(0)
    expect(st.alerts).toHaveLength(0)
  })

  it("no sell_site_order_id: plain not-found, no alert", async () => {
    await event(null, true)
    expect(st.alerts).toHaveLength(0)
  })
})
