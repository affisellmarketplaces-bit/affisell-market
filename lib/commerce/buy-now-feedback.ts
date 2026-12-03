/**
 * What the shopper is told after a one-tap "Buy" that did NOT reach the payment page (pure, client-safe).
 *
 * Before this, three entry points (catalogue card, Discover feed, Pulse) awaited the buy and ignored the outcome: an
 * error, a stock-out or a refused payment left the button looking as if nothing happened — the worst signal for a
 * shopper who just tried to pay. One mapping now, shared by the hook that runs every one-tap buy.
 *
 * Returns a `checkoutErrors.*` message key, or null when nothing must be said (redirected to Stripe / to the cart, or
 * waiting for the identity sheet).
 */
export type BuyNowFeedbackKey = "productTemporarilyUnavailable" | "productOutOfStock" | "retryLater"

export function buyNowFeedbackKey(
  outcome: "stripe" | "cart" | "error" | "needs_identity" | { kind: string }
): BuyNowFeedbackKey | null {
  if (outcome === "stripe" || outcome === "cart" || outcome === "needs_identity") return null
  if (outcome === "error") return "retryLater"
  if (outcome.kind === "temporarily_unavailable") return "productTemporarilyUnavailable"
  if (outcome.kind === "out_of_stock") return "productOutOfStock"
  return "retryLater"
}
