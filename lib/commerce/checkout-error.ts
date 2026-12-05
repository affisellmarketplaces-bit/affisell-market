/**
 * One reading of a refused payment, for every "pay" entry point (cart, blind checkout, reseller boutique, fast
 * checkout). The server answers with language-neutral codes; a code must NEVER be shown raw to a shopper
 * (before this, the blind checkout printed "PRODUCT_TEMPORARILY_UNAVAILABLE" as the error text) and a refusal that
 * retrying cannot fix must never be presented as "try again in a moment".
 */

export type CheckoutRefusalKind =
  | "temporarily_unavailable" // supplier channel closed / cannot be delivered now (#35/#76) — retry will not help
  | "out_of_stock"
  | "destination_unavailable"
  | "minimum_not_met"
  | "payment_unavailable" // Stripe down / session failed — retry may help
  | "not_found"
  | "generic"

export function checkoutRefusalKind(status: number, body: unknown): CheckoutRefusalKind {
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
  const code = typeof o.error === "string" ? o.error : ""
  const sub = typeof o.code === "string" ? o.code : ""
  if (code === "PRODUCT_TEMPORARILY_UNAVAILABLE" || sub === "checkout_deliverability_refused") return "temporarily_unavailable"
  if (code === "out_of_stock" || code === "OUT_OF_STOCK" || code === "GHOST_OUT_OF_STOCK") return "out_of_stock"
  if (code === "delivery_destination_unavailable" || code === "checkout_region_blocked") return "destination_unavailable"
  if (code === "checkout_minimum_not_met" || code === "stripe_minimum_not_met") return "minimum_not_met"
  if (code === "stripe_unavailable" || code === "stripe_session_failed" || status >= 500) return "payment_unavailable"
  if (code === "listing_not_found" || status === 404) return "not_found"
  return "generic"
}

/** Whether retrying the same payment can succeed (drives "Réessayer" vs "Retirer l'article"). */
export function refusalIsRetryable(kind: CheckoutRefusalKind): boolean {
  return kind === "payment_unavailable" || kind === "generic"
}
