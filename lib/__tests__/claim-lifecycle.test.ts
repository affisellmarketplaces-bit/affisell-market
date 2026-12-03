import { describe, expect, it } from "vitest"

import {
  claimInvariantViolations,
  INITIAL_CLAIM,
  isReclaimable,
  transitionClaim,
  type ClaimEvent,
  type ClaimState,
} from "@/lib/supplier-purchase/claim-lifecycle"

/** Seeded PRNG (mulberry32): deterministic histories, reproducible failures. */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const EVENTS = (r: () => number): ClaimEvent => {
  const ids = ["S-1", "S-2"]
  const id = ids[Math.floor(r() * ids.length)]!
  const all: ClaimEvent[] = [
    { type: "claim" },
    { type: "paid" },
    { type: "supplier_placed", supplierOrderId: id },
    { type: "supplier_rejected" },
    { type: "send_failed_unknown" },
    { type: "expired" },
    { type: "late_placed", supplierOrderId: id },
    { type: "late_rejected" },
    { type: "human_resolved", as: r() < 0.5 ? "placed" : "rejected", supplierOrderId: id },
  ]
  return all[Math.floor(r() * all.length)]!
}

describe("supplier purchase claim lifecycle — invariants over random histories (expiry, late answers)", () => {
  it("C1–C6 hold after every event of 50 000 random histories", () => {
    const r = rng(20261202)
    for (let h = 0; h < 50_000; h++) {
      let s: ClaimState = INITIAL_CLAIM
      const len = 1 + Math.floor(r() * 12)
      for (let i = 0; i < len; i++) {
        const e = EVENTS(r)
        const d = transitionClaim(s, e)
        const v = claimInvariantViolations(s, e, d)
        if (v.length) throw new Error(`history ${h} step ${i} ${JSON.stringify(s)} + ${JSON.stringify(e)} → ${v.join(",")}`)
        s = d.next
      }
    }
  })

  it("expiry of an in-flight claim → uncertain + human, never re-claimable", () => {
    const claimed = transitionClaim(INITIAL_CLAIM, { type: "claim" }).next
    const d = transitionClaim(claimed, { type: "expired" })
    expect(d.next).toMatchObject({ status: "uncertain", needsHuman: true })
    expect(isReclaimable(d.next)).toBe(false)
    expect(transitionClaim(d.next, { type: "claim" }).accepted).toBe(false)
  })

  it("late placement on an uncertain claim attaches it (AutoDS orphan attach semantics)", () => {
    let s = transitionClaim(INITIAL_CLAIM, { type: "claim" }).next
    s = transitionClaim(s, { type: "send_failed_unknown" }).next
    const d = transitionClaim(s, { type: "late_placed", supplierOrderId: "ADS-1" })
    expect(d).toMatchObject({ accepted: true, reason: "attached", next: { status: "placed", supplierOrderId: "ADS-1" } })
  })

  it("late placement AFTER a rejection is flagged (the key may have been re-bought: duplicate suspected)", () => {
    let s = transitionClaim(INITIAL_CLAIM, { type: "claim" }).next
    s = transitionClaim(s, { type: "supplier_rejected" }).next
    const d = transitionClaim(s, { type: "late_placed", supplierOrderId: "S-9" })
    expect(d.reason).toBe("placed_after_rejection")
    expect(d.next.needsHuman).toBe(true)
    expect(isReclaimable(d.next)).toBe(false) // no new purchase until a person looked
  })

  it("a rejection after money left is never a clean 'no' (uncertain until the money is recovered)", () => {
    let s = transitionClaim(INITIAL_CLAIM, { type: "claim" }).next
    s = transitionClaim(s, { type: "paid" }).next
    s = transitionClaim(s, { type: "supplier_rejected" }).next
    expect(s.status).toBe("uncertain")
    expect(transitionClaim(s, { type: "human_resolved", as: "rejected" }).reason).toBe("paid_claim_cannot_be_rejected")
  })

  it("a late 'no' never re-opens an uncertain key by itself", () => {
    let s = transitionClaim(INITIAL_CLAIM, { type: "claim" }).next
    s = transitionClaim(s, { type: "send_failed_unknown" }).next
    expect(transitionClaim(s, { type: "late_rejected" }).next.status).toBe("uncertain")
  })

  it("legitimate path stays possible: rejected cleanly (no money) → a new attempt may claim again", () => {
    let s = transitionClaim(INITIAL_CLAIM, { type: "claim" }).next
    s = transitionClaim(s, { type: "supplier_rejected" }).next
    const again = transitionClaim(s, { type: "claim" })
    expect(again).toMatchObject({ accepted: true, next: { status: "claimed", attempts: 2 } })
    expect(transitionClaim(again.next, { type: "supplier_placed", supplierOrderId: "S-1" }).next.status).toBe("placed")
  })
})
