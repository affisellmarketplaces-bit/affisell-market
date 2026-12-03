import { beforeEach, describe, expect, it, vi } from "vitest"

const st = vi.hoisted(() => ({ list: [] as unknown[], fail: false, hasMore: false }))
vi.mock("@/lib/stripe", () => ({
  getStripeClient: () => ({
    transfers: {
      list: async () => {
        if (st.fail) throw Object.assign(new Error("api"), { statusCode: 500 })
        return { data: st.list, has_more: st.hasMore }
      },
    },
  }),
}))
vi.mock("@/lib/prisma", () => ({ prisma: {} }))
vi.mock("@/lib/payout-settlement", () => ({ recordStripePayoutSettlement: vi.fn() }))
vi.mock("@/lib/stripe-webhook-observability", () => ({ logStripeWebhookError: vi.fn() }))

import { closedLegVerdict, mayHaveBeenSent } from "@/lib/transfers/closed-leg.server"

const leg = (o: Record<string, unknown> = {}) => ({
  id: "a1", orderId: "o1", role: "AFFILIATE" as const, destination: "acct_aff",
  attempts: 1, lastAttemptAt: null, errorCode: "StripeConnectionError", stripeTransferId: null, ...o,
})
const tr = (o: Record<string, unknown> = {}) => ({ id: "tr_1", amount: 1000, destination: "acct_aff", reversed: false, metadata: { role: "AFFILIATE" }, ...o })

describe("closed leg — PROPOSAL for A: ask Stripe before closing a leg that may have been paid", () => {
  beforeEach(() => Object.assign(st, { list: [], fail: false, hasMore: false }))
  it("never sent → close, Stripe not asked", async () => {
    st.fail = true
    expect(mayHaveBeenSent({ attempts: 0, lastAttemptAt: null, errorCode: null, stripeTransferId: null })).toBe(false)
    expect(await closedLegVerdict(leg({ attempts: 0, errorCode: null }))).toEqual({ kind: "close" })
  })
  it("sent, no transfer, complete list → close", async () => expect(await closedLegVerdict(leg())).toEqual({ kind: "close" }))
  it("sent, one matching transfer → adopt it (no second transfer)", async () => {
    st.list = [tr()]
    expect(await closedLegVerdict(leg())).toEqual({ kind: "adopt", transfer: { id: "tr_1", amount: 1000, reversed: false, amountReversed: 0 } })
  })
  it("a transfer in another currency is held, a partly reversed one is adopted with what was already reversed", async () => {
    st.list = [tr({ currency: "gbp" })]
    expect(await closedLegVerdict(leg())).toMatchObject({ kind: "in_doubt", code: "CLOSE_TRANSFER_CURRENCY_MISMATCH" })
    st.list = [tr({ currency: "eur", amount_reversed: 400 })]
    expect(await closedLegVerdict(leg())).toMatchObject({ kind: "adopt", transfer: { id: "tr_1", amountReversed: 400 } })
  })
  it("a transfer to another account or another role is NOT this leg's", async () => {
    st.list = [tr({ destination: "acct_other" }), tr({ id: "tr_2", metadata: { role: "SUPPLIER" } })]
    expect(await closedLegVerdict(leg())).toEqual({ kind: "close" })
  })
  it("several, fully reversed, incomplete list or failing search → in doubt (held for a person)", async () => {
    st.list = [tr(), tr({ id: "tr_2" })]
    expect((await closedLegVerdict(leg())).kind).toBe("in_doubt")
    st.list = [tr({ reversed: true })]
    expect(await closedLegVerdict(leg())).toMatchObject({ kind: "in_doubt", code: "CLOSE_TRANSFER_REVERSED" })
    st.list = []
    st.hasMore = true
    expect(await closedLegVerdict(leg())).toMatchObject({ kind: "in_doubt", code: "CLOSE_TRANSFERS_UNLISTED" })
    st.hasMore = false
    st.fail = true
    expect(await closedLegVerdict(leg())).toMatchObject({ kind: "in_doubt", code: "CLOSE_SEARCH_FAILED" })
  })
})
