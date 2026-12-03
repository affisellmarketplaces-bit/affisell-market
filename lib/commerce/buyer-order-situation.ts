/**
 * What a shopper must understand about their order RIGHT NOW (pure, client-safe) — so a paid order that is waiting
 * for us is never hidden behind a bare "Paid" chip.
 *
 * Inputs are facts the buyer API already returns (status, dates, tracking, refund on a return), plus ONE optional field
 * proposed to the backend sessions (A: state machine, B: supplier purchases): `attention`, a buyer-safe projection of
 * the internal supplier-purchase state. Without it (today) the situation still detects "paid, no tracking number for a
 * while" from dates alone; with it, the message becomes exact ("we are checking with the supplier").
 *
 * Copy rules: say what is happening, what the shopper has to do (usually nothing), and what was or was not charged —
 * never promise an outcome the business rules have not decided (refund policy wording is a founder/A decision, see
 * docs/design/COMMERCE-CONTINUITY-2026-12.md).
 */

export type OrderAttention =
  | null
  /** A supplier purchase is pending a human check (uncertain result, channel closed after payment, manual review). */
  | "supplier_check"
  /** Refund decided and sent to the bank (Stripe refund pending or succeeded). */
  | "refund_in_progress"

export type BuyerOrderFacts = {
  status: string
  createdAt: string
  trackingNumber: string | null
  deliveredAt: string | null
  attention?: OrderAttention
}

export type BuyerOrderSituation =
  | { kind: "none" }
  /**
   * Paid, no tracking number for a while (dates only). It NEVER means "not shipped" (founder decision 2026-12-02):
   * some parcels travel without tracking — the copy says exactly that.
   */
  | { kind: "preparing_long"; days: number }
  | { kind: "supplier_check"; days: number } // exact: we are checking with the supplier (needs `attention`)
  | { kind: "refund_in_progress" }

/**
 * Display threshold only (founder decision 2026-12-02): after this many days without tracking, the order page
 * explains. Not a business rule — no refund, escalation or status is derived from it.
 */
export const PREPARING_LONG_AFTER_DAYS = 4

export function buyerOrderSituation(f: BuyerOrderFacts, now: Date = new Date()): BuyerOrderSituation {
  const status = f.status.trim().toLowerCase()
  if (f.attention === "refund_in_progress") return { kind: "refund_in_progress" }
  if (status === "refunded" || status === "cancelled" || f.deliveredAt || f.trackingNumber) return { kind: "none" }
  if (status !== "paid" && status !== "preparing") return { kind: "none" }
  const created = Date.parse(f.createdAt)
  const days = Number.isFinite(created) ? Math.max(0, Math.floor((now.getTime() - created) / 86_400_000)) : 0
  if (f.attention === "supplier_check") return { kind: "supplier_check", days }
  if (days >= PREPARING_LONG_AFTER_DAYS) return { kind: "preparing_long", days }
  return { kind: "none" }
}
