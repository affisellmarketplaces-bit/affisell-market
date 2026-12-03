import { describe, expect, it } from "vitest"

import {
  refundRetryVerdict,
  retryFailedShipSlaRefunds,
  SHIP_SLA_REFUND_MAX_RETRIES,
  SHIP_SLA_REFUND_RETRY_PER_RUN,
  type ShipSlaRefundCandidate,
} from "@/lib/orders/ship-sla-refund-retry"

const NOW = new Date("2026-12-03T14:00:00Z")
const H = 3600 * 1000
const entry = (over: Record<string, unknown> = {}) => [
  { source: "ship_sla_auto_cancel", policyReason: "no_engagement", refunded: false, refundError: "Request timed out", ...over },
]
const cand = (id: string, ageMs: number, errs: unknown = entry()): ShipSlaRefundCandidate => ({
  id,
  autoCancelledAt: new Date(NOW.getTime() - ageMs),
  fulfillmentErrors: errs,
})

function deps(cands: ShipSlaRefundCandidate[], refundOk: (id: string) => boolean) {
  const saved = new Map<string, unknown>()
  const refunded: string[] = []
  return {
    saved,
    refunded,
    d: {
      findCandidates: async () => cands,
      refund: async (id: string) => {
        refunded.push(id)
        return refundOk(id) ? { ok: true, stripeRefundId: `re_${id}` } : { ok: false, error: "Stripe down" }
      },
      saveAttempt: async (id: string, fe: unknown) => void saved.set(id, fe),
    },
  }
}

describe("Ship Pulse — a failed buyer refund after an auto-cancel is retried, never forgotten", () => {
  it("verdicts: too recent, refunded, permanent error, exhausted, not a Ship Pulse cancel", () => {
    expect(refundRetryVerdict(cand("a", 5 * 60 * 1000), NOW)).toBe("skip_too_recent")
    expect(refundRetryVerdict(cand("a", H, entry({ refunded: true })), NOW)).toBe("skip_refunded")
    expect(refundRetryVerdict(cand("a", H, entry({ refundError: "no_stripe_charge" })), NOW)).toBe("skip_permanent")
    expect(refundRetryVerdict(cand("a", H, entry({ refundRetries: SHIP_SLA_REFUND_MAX_RETRIES })), NOW)).toBe("skip_exhausted")
    expect(refundRetryVerdict(cand("a", H, [{ source: "auto_buy_failure" }]), NOW)).toBe("skip_not_ship_sla")
    expect(refundRetryVerdict(cand("a", H), NOW)).toBe("retry")
  })

  it("a recovered refund is recorded on the order (refunded: true, refund id, attempt counted)", async () => {
    const { d, saved } = deps([cand("o1", 2 * H)], () => true)
    const r = await retryFailedShipSlaRefunds(NOW, d)
    expect(r.recovered).toEqual(["o1"])
    const e = (saved.get("o1") as Array<Record<string, unknown>>)[0]
    expect(e).toMatchObject({ refunded: true, stripeRefundId: "re_o1", refundError: null, refundRetries: 1, policyReason: "no_engagement" })
  })

  it("still failing after 24 h: escalated to a person; failing within 24 h: retried quietly", async () => {
    const { d } = deps([cand("young", 2 * H), cand("old", 30 * H)], () => false)
    const r = await retryFailedShipSlaRefunds(NOW, d)
    expect(r.stillFailing.sort()).toEqual(["old", "young"])
    expect(r.escalate).toEqual(["old"])
  })

  it("permanent errors and exhausted orders are never sent to Stripe again, but always escalated", async () => {
    const { d, refunded } = deps(
      [cand("p", 2 * H, entry({ refundError: "no_stripe_charge" })), cand("x", 2 * H, entry({ refundRetries: 99 }))],
      () => true,
    )
    const r = await retryFailedShipSlaRefunds(NOW, d)
    expect(refunded).toEqual([])
    expect(r.escalate.sort()).toEqual(["p", "x"])
  })

  it("bounded per run: at most SHIP_SLA_REFUND_RETRY_PER_RUN calls to Stripe", async () => {
    const many = Array.from({ length: 30 }, (_, i) => cand(`o${i}`, 2 * H))
    const { d, refunded } = deps(many, () => false)
    const r = await retryFailedShipSlaRefunds(NOW, d)
    expect(refunded).toHaveLength(SHIP_SLA_REFUND_RETRY_PER_RUN)
    expect(r.retried).toBe(SHIP_SLA_REFUND_RETRY_PER_RUN)
  })

  it("a refund call that throws is counted as a failure, the run goes on", async () => {
    const { d, saved } = deps([cand("a", 2 * H), cand("b", 2 * H)], () => true)
    d.refund = async (id: string) => {
      if (id === "a") throw new Error("boom")
      return { ok: true, stripeRefundId: "re_b" }
    }
    const r = await retryFailedShipSlaRefunds(NOW, d)
    expect(r.stillFailing).toEqual(["a"])
    expect(r.recovered).toEqual(["b"])
    expect((saved.get("a") as Array<Record<string, unknown>>)[0]).toMatchObject({ refunded: false, refundError: "boom" })
  })
})
