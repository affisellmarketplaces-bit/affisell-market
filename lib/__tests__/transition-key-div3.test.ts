import { describe, expect, it } from "vitest"

import { transitionKey as keyB } from "@/lib/reliability/transition-journal-contract"

/**
 * DIV-3 — executable evidence for session A's arbitration (A owns the rule; nothing here is wired).
 * The two keys in the code base, each written believing it was the other session's:
 *   A (#82, transition-recorder.ts)       transition:{order}:{event}:{status}|{SETTLEMENT}           (state BEFORE)
 *   B (#78, transition-journal-contract)  transition:{order}:{event}:{from}→{to}:{provider}:{eventId} (delivery)
 * Two concrete histories decide between them; neither key passes both. A third shape (the business FACT id —
 * Stripe refund id, supplier shipment id…) passes both. Proposal only.
 */
type St = { status: string; settlement: string }
const keyA = (orderId: string, event: string, before: St) =>
  `transition:${orderId}:${event}:${before.status.toLowerCase()}|${before.settlement.toUpperCase()}`
const keyFact = (orderId: string, event: string, factId: string) => `transition:${orderId}:${event}:${factId}`

type Delivery = { event: string; before: St; after: St; provider: string; deliveryId: string; factId: string }
/** Rows a journal keeps (unique key) = effects enqueued (refund e-mail, clawback, ...). */
const effects = (ds: Delivery[], key: (d: Delivery) => string) => new Set(ds.map(key)).size

const PAID = { status: "paid", settlement: "PAID" }
const PART = { status: "paid", settlement: "PARTIALLY_REFUNDED" }
const A = (d: Delivery) => keyA("o1", d.event, d.before)
const B = (d: Delivery) => keyB({ orderId: "o1", event: d.event, fromState: d.before, toState: d.after, source: { provider: d.provider, eventId: d.deliveryId } })
const F = (d: Delivery) => keyFact("o1", d.event, d.factId)

describe("DIV-3 — which journal key loses or duplicates a fact", () => {
  // History 1: three DIFFERENT partial refunds (re_1, re_2, re_3). Truth: 3 facts → 3 refund effects.
  const threePartials: Delivery[] = [
    { event: "refund_succeeded", before: PAID, after: PART, provider: "stripe", deliveryId: "evt_1", factId: "re_1" },
    { event: "refund_succeeded", before: PART, after: PART, provider: "stripe", deliveryId: "evt_2", factId: "re_2" },
    { event: "refund_succeeded", before: PART, after: PART, provider: "stripe", deliveryId: "evt_3", factId: "re_3" },
  ]
  // History 2: ONE refund (re_9) seen twice through two channels (Stripe webhook + ops resync). Truth: 1 effect.
  const oneRefundTwoChannels: Delivery[] = [
    { event: "refund_succeeded", before: PAID, after: PART, provider: "stripe", deliveryId: "evt_9", factId: "re_9" },
    { event: "refund_succeeded", before: PAID, after: PART, provider: "ops", deliveryId: "resync_77", factId: "re_9" },
  ]

  it("A's key (state before) LOSES the 3rd partial refund: 2 effects for 3 refunds", () => {
    expect(effects(threePartials, A)).toBe(2)
    expect(effects(oneRefundTwoChannels, A)).toBe(1)
  })
  it("B's key (delivery id) DUPLICATES one refund seen through two channels: 2 effects for 1 refund", () => {
    expect(effects(threePartials, B)).toBe(3)
    expect(effects(oneRefundTwoChannels, B)).toBe(2)
  })
  it("a business-fact key is exact on both histories", () => {
    expect(effects(threePartials, F)).toBe(3)
    expect(effects(oneRefundTwoChannels, F)).toBe(1)
  })
})
