import { describe, expect, it } from "vitest"

import {
  compareLegionRecoveryPolicies,
  legionRecoveryTargetCents,
  planLegionOverrideRecovery,
  type LegionRecoveryInput,
} from "@/lib/legion/override-recovery"

const base: LegionRecoveryInput = {
  orderId: "ord_1",
  policy: "proportional",
  paidCents: 200,
  alreadyRecoveredCents: 0,
  chargedCents: 10_000,
  refundedCents: 0,
  disputeLost: false,
  minReversalCents: 50,
}

describe("legion override recovery — targets per policy", () => {
  it("policy none never recovers anything", () => {
    expect(planLegionOverrideRecovery({ ...base, policy: "none", refundedCents: 10_000 })).toMatchObject({
      reverseCents: 0,
      reason: "policy_none",
    })
  })

  it("proportional: half refunded → half of what was PAID", () => {
    expect(legionRecoveryTargetCents({ ...base, refundedCents: 5000 })).toBe(100)
  })

  it("proportional floors: the sponsor is never asked for a cent the refund did not cause", () => {
    expect(legionRecoveryTargetCents({ ...base, paidCents: 199, refundedCents: 3333 })).toBe(66)
  })

  it("full_on_full_refund ignores partial refunds but takes everything on a full refund or a lost dispute", () => {
    expect(legionRecoveryTargetCents({ ...base, policy: "full_on_full_refund", refundedCents: 9999 })).toBe(0)
    expect(legionRecoveryTargetCents({ ...base, policy: "full_on_full_refund", refundedCents: 10_000 })).toBe(200)
    expect(legionRecoveryTargetCents({ ...base, policy: "full_on_full_refund", disputeLost: true })).toBe(200)
  })

  it("a lost dispute recovers the whole paid override under proportional too", () => {
    expect(legionRecoveryTargetCents({ ...base, disputeLost: true })).toBe(200)
  })

  it("proportional_after_vesting: before vesting = proportional, after vesting = nothing", () => {
    const vestedAt = new Date("2026-12-31T00:00:00Z")
    const before = { ...base, policy: "proportional_after_vesting" as const, refundedCents: 10_000, vestedAt }
    expect(legionRecoveryTargetCents({ ...before, eventAt: new Date("2026-12-30T00:00:00Z") })).toBe(200)
    expect(
      planLegionOverrideRecovery({ ...before, eventAt: new Date("2026-12-31T00:00:00Z") }),
    ).toMatchObject({ reverseCents: 0, reason: "vested" })
  })

  it("never more than what was really paid (refund larger than the charge, bad data)", () => {
    expect(legionRecoveryTargetCents({ ...base, refundedCents: 50_000 })).toBe(200)
  })

  it("nothing paid → nothing to recover", () => {
    expect(planLegionOverrideRecovery({ ...base, paidCents: 0, refundedCents: 10_000 }).reason).toBe("nothing_paid")
  })
})

describe("legion override recovery — idempotency, replays, order of events", () => {
  it("the same state twice gives the same key and the second run recovers nothing", () => {
    const first = planLegionOverrideRecovery({ ...base, refundedCents: 5000 })
    expect(first).toMatchObject({ reverseCents: 100, idempotencyKey: "legion_recover_ord_1_100", reason: "recover" })
    const replay = planLegionOverrideRecovery({ ...base, refundedCents: 5000, alreadyRecoveredCents: 100 })
    expect(replay).toMatchObject({ reverseCents: 0, reason: "already_recovered" })
  })

  it("two concurrent runs that saw the same state send the SAME key (Stripe dedupes the second)", () => {
    const a = planLegionOverrideRecovery({ ...base, refundedCents: 5000 })
    const b = planLegionOverrideRecovery({ ...base, refundedCents: 5000 })
    expect(a.idempotencyKey).toBe(b.idempotencyKey)
  })

  it("a later, larger refund recovers only the difference, under a new key", () => {
    const next = planLegionOverrideRecovery({ ...base, refundedCents: 10_000, alreadyRecoveredCents: 100 })
    expect(next).toMatchObject({ reverseCents: 100, idempotencyKey: "legion_recover_ord_1_200" })
  })

  it("a refund that FAILED after recovery (#51) is reported over-recovered, never given back automatically", () => {
    const plan = planLegionOverrideRecovery({ ...base, refundedCents: 0, alreadyRecoveredCents: 100 })
    expect(plan).toMatchObject({ reverseCents: 0, overRecoveredCents: 100, reason: "over_recovered" })
  })

  it("small amounts wait (deferred) unless it is the final remainder of a full loss", () => {
    expect(planLegionOverrideRecovery({ ...base, refundedCents: 1000 })).toMatchObject({
      reverseCents: 0,
      deferredCents: 20,
      reason: "below_minimum",
    })
    expect(
      planLegionOverrideRecovery({ ...base, refundedCents: 10_000, alreadyRecoveredCents: 180 }),
    ).toMatchObject({ reverseCents: 20, reason: "recover" })
  })

  it("any sequence of refunds, in any order, with replays: total recovered never exceeds paid nor the final target", () => {
    let seed = 42
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31
      return seed % n
    }
    for (let run = 0; run < 400; run += 1) {
      const paid = 1 + rnd(5000)
      const charged = 100 + rnd(100_000)
      const steps = 1 + rnd(6)
      let refunded = 0
      let recovered = 0
      const policy = (["proportional", "full_on_full_refund"] as const)[rnd(2)]
      for (let i = 0; i < steps; i += 1) {
        refunded = Math.min(charged, refunded + rnd(charged))
        const replays = 1 + rnd(3)
        for (let r = 0; r < replays; r += 1) {
          const plan = planLegionOverrideRecovery({
            ...base,
            policy,
            paidCents: paid,
            chargedCents: charged,
            refundedCents: refunded,
            alreadyRecoveredCents: recovered,
          })
          recovered += plan.reverseCents
          expect(recovered).toBeLessThanOrEqual(paid)
          expect(recovered).toBeLessThanOrEqual(plan.targetCents)
        }
      }
      const final = legionRecoveryTargetCents({ ...base, policy, paidCents: paid, chargedCents: charged, refundedCents: refunded })
      expect(recovered).toBeLessThanOrEqual(final)
      if (refunded >= charged) expect(recovered).toBe(paid)
    }
  })
})

describe("compareLegionRecoveryPolicies — decision support", () => {
  it("gives one plan per candidate policy for the same order", () => {
    const all = compareLegionRecoveryPolicies({ ...base, refundedCents: 5000 })
    expect(Object.keys(all).sort()).toEqual(["full_on_full_refund", "none", "proportional", "proportional_after_vesting"])
    expect(all.proportional.reverseCents).toBe(100)
    expect(all.full_on_full_refund.reverseCents).toBe(0)
    expect(all.none.reverseCents).toBe(0)
  })
})
