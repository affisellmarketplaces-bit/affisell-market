import { describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

import { applyLegionReferralOverrideOnFulfill } from "@/lib/legion/apply-referral-override"
import { planLegionOverrideReservation } from "@/lib/legion/split"

describe("planLegionOverrideReservation (pure)", () => {
  it("takes the whole override from the commission when it is large enough", () => {
    expect(
      planLegionOverrideReservation({ overrideCents: 200, affiliatePayoutCents: 1500, affiliateMarginRetainedCents: 0 })
    ).toEqual({ appliedCents: 200, fromCommissionCents: 200, fromMarginCents: 0 })
  })

  it("completes from the retained margin, never beyond the filleul's whole share", () => {
    expect(
      planLegionOverrideReservation({ overrideCents: 200, affiliatePayoutCents: 50, affiliateMarginRetainedCents: 30 })
    ).toEqual({ appliedCents: 80, fromCommissionCents: 50, fromMarginCents: 30 })
  })

  it("an empty share reserves nothing", () => {
    expect(
      planLegionOverrideReservation({ overrideCents: 200, affiliatePayoutCents: 0, affiliateMarginRetainedCents: 0 })
    ).toEqual({ appliedCents: 0, fromCommissionCents: 0, fromMarginCents: 0 })
  })

  it("never returns a negative or fractional amount", () => {
    const r = planLegionOverrideReservation({
      overrideCents: 199.6,
      affiliatePayoutCents: -10,
      affiliateMarginRetainedCents: 120.4,
    })
    expect(r).toEqual({ appliedCents: 120, fromCommissionCents: 0, fromMarginCents: 120 })
  })
})

function fakeTx(order: { affiliatePayoutCents: number; affiliateMarginRetainedCents: number; commissionCents: number }) {
  const update = vi.fn(async (_args: unknown) => ({}))
  const tx = {
    storeProfile: { findUnique: vi.fn(async () => ({ id: "sp_filleul" })) },
    order: {
      findUnique: vi.fn(async () => ({ ...order, legionOverrideAmount: null, legionPayoutStatus: null })),
      update,
    },
    legionReferral: {
      findFirst: vi.fn(async () => ({ sponsorId: "sp_sponsor", overrideRate: 0.02, status: "active" })),
    },
  }
  return { tx, update }
}

describe("applyLegionReferralOverrideOnFulfill — what is stored is what will be paid", () => {
  it("stores the CLAMPED override when the filleul's share is smaller than price × 2%", async () => {
    // 100 € sale, 2% = 2.00 €, but the filleul only has 0.80 € (0.50 commission + 0.30 margin).
    const { tx, update } = fakeTx({ affiliatePayoutCents: 50, affiliateMarginRetainedCents: 30, commissionCents: 50 })
    const r = await applyLegionReferralOverrideOnFulfill(tx as never, {
      orderId: "ord_1",
      affiliateId: "u_filleul",
      sellingPriceCents: 10_000,
    })
    expect(r).toMatchObject({ applied: true, overrideCents: 80 })
    const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data
    // Before the fix this was 2 (the theoretical override): payLegionOverrideForOrder transferred 2.00 €,
    // of which 1.20 € came out of Affisell's balance.
    expect(data.legionOverrideAmount).toBe(0.8)
    expect(data.affiliatePayoutCents).toBe(0)
    expect(data.affiliateMarginRetainedCents).toBe(0)
    expect(data.commissionCents).toBe(0)
    expect(data.legionPayoutStatus).toBe("reserved")
  })

  it("stores the full override when the share covers it (unchanged behaviour)", async () => {
    const { tx, update } = fakeTx({ affiliatePayoutCents: 1500, affiliateMarginRetainedCents: 0, commissionCents: 1500 })
    await applyLegionReferralOverrideOnFulfill(tx as never, {
      orderId: "ord_2",
      affiliateId: "u_filleul",
      sellingPriceCents: 10_000,
    })
    const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data
    expect(data.legionOverrideAmount).toBe(2)
    expect(data.affiliatePayoutCents).toBe(1300)
    expect(data.commissionCents).toBe(1300)
  })

  it("reserves NOTHING when the filleul has no share at all (no sponsor payout from Affisell's balance)", async () => {
    const { tx, update } = fakeTx({ affiliatePayoutCents: 0, affiliateMarginRetainedCents: 0, commissionCents: 0 })
    const r = await applyLegionReferralOverrideOnFulfill(tx as never, {
      orderId: "ord_3",
      affiliateId: "u_filleul",
      sellingPriceCents: 10_000,
    })
    expect(r.applied).toBe(false)
    const data = (update.mock.calls[0][0] as { data: Record<string, unknown> }).data
    expect(data).toEqual({ storeProfileId: "sp_filleul" })
  })
})
