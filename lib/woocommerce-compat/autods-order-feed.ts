/**
 * The WooCommerce-compatible ORDER FEED (`GET /wp-json/wc/v3/orders`, `GET …/orders/:id`) is DISABLED BY DESIGN.
 * Pure. Founder decision 02/12/2026, after A's second review of #76 (N1, N2).
 *
 * Why it is not merely "off by default" but closed in code:
 *   - AutoDS imports what this feed lists and BUYS it on its side. A feed purchase takes no claim and no daily quota
 *     (N2): with the `autods` channel open it would be a second, UNBOUNDED purchase path, beside the bounded direct API
 *     (`submitPaidOrderToAutoDS`, claim + quota + money fence).
 *   - With both modes on, an order already sent by the API (in flight `PENDING`, or `UNCERTAIN` — no AutoDS id yet)
 *     could be imported again and bought twice (N1). Filtering on `autodsStatus` narrows that but cannot close it: the
 *     feed is a READ, AutoDS may act on a list it read before the API call started.
 *   - A single environment flag (`AUTODS_WOOCOMMERCE_EXPOSE_ORDERS=1`) was enough to open it: one forgotten variable.
 * The direct API is the one AutoDS purchase path. The legacy flag is now IGNORED (reported once in the logs so a
 * deployment that still sets it is visible). The PUT that receives tracking from AutoDS is unchanged (it only writes
 * facts through the guarded writers).
 *
 * Re-enabling it is a CODE change that must first provide (docs/SUPPLIER-PURCHASES.md, "AutoDS order feed"):
 *   1. a claim `order:<id>` taken for every order BEFORE it is listed (the same lock as the API, so the two modes can
 *      never buy one order twice), released only by proof of non-purchase;
 *   2. the channel's daily quota consumed by each exposed order, atomically with that claim;
 *   3. mutual exclusion with the direct API (refused while `AUTODS_API_KEY` is set), so one order has one path;
 *   4. the money fence + `whereOrderPurchasable()` (A) on every listed order, and `autodsStatus IS NULL`;
 *   5. an owner decision recorded in the docs.
 */
export type AutodsOrderFeedDecision = { exposed: false; reason: "disabled_by_design"; legacyFlagSet: boolean }

export function autodsOrderFeedDecision(env: Record<string, string | undefined>): AutodsOrderFeedDecision {
  return {
    exposed: false,
    reason: "disabled_by_design",
    legacyFlagSet: (env.AUTODS_WOOCOMMERCE_EXPOSE_ORDERS ?? "").trim() !== "",
  }
}

let reported = false
/** Logs ONCE per instance when a deployment still sets the legacy flag (it no longer opens anything). */
export function reportLegacyFeedFlagOnce(decision: AutodsOrderFeedDecision): void {
  if (reported || !decision.legacyFlagSet) return
  reported = true
  console.warn("[autods-order-feed]", {
    result: "legacy_flag_ignored",
    detail: "AUTODS_WOOCOMMERCE_EXPOSE_ORDERS is set but the order feed is disabled by design (direct API only)",
  })
}
