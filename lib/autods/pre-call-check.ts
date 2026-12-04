/**
 * PRE-CALL protection for AutoDS purchases (session B, 02/12) — closes the double purchases C7 cannot see.
 *
 * C7 blocks a key once AutoDS SIGNALS an order we never reserved. The simulation (scripts/sql/sim-autods-double-
 * purchase.ts) showed what remains: an order bought OUTSIDE any reservation (the legacy WooCommerce feed, a manual buy in
 * the AutoDS dashboard) and re-bought by the engine BEFORE any signal arrives. Only a check BEFORE the create call can
 * stop that. Pure decision; the caller runs it INSIDE the purchase reservation (claim held: no concurrent send).
 *
 *   1. A lookup adapter is configured (search AutoDS by OUR id, `sell_site_order_id`):
 *        found  → never send; the order exists — attach it (claim → placed with AutoDS's id);
 *        absent → send;
 *        error  → never send (nothing created; the claim is released as rejected and retried later).
 *   2. No adapter (today: AutoDS's search API is not confirmed):
 *        orders created BEFORE `AUTODS_LEGACY_FEED_RETIRED_AT` (when the feed / manual era ended) may already exist at
 *        AutoDS → never sent automatically (ops checks AutoDS by our id, then records or buys through the reservation);
 *        cutoff NOT configured → every order is treated as legacy (fail closed);
 *        orders created after the cutoff → send (no claimless path exists in code after #76; manual buys must go
 *        through `resolve:supplier-purchase-claim` first — reopening condition).
 */
export type AutoDsLookup = { kind: "found"; autodsOrderId: string } | { kind: "absent" } | { kind: "error"; detail: string }

export type PreCallDecision =
  | { action: "send" }
  | { action: "attach_existing"; autodsOrderId: string }
  | { action: "do_not_send"; reason: string }

export function parseLegacyCutoff(raw: string | undefined): Date | null {
  const v = raw?.trim()
  if (!v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

export function decideAutoDsPreCall(args: {
  orderCreatedAt: Date
  legacyCutoff: Date | null
  lookup: AutoDsLookup | null
}): PreCallDecision {
  if (args.lookup) {
    if (args.lookup.kind === "found") {
      const id = args.lookup.autodsOrderId.trim()
      return id ? { action: "attach_existing", autodsOrderId: id } : { action: "do_not_send", reason: "autods_lookup_found_without_id" }
    }
    if (args.lookup.kind === "error") return { action: "do_not_send", reason: `autods_lookup_error:${args.lookup.detail.slice(0, 80)}` }
    return { action: "send" }
  }
  if (!args.legacyCutoff) return { action: "do_not_send", reason: "autods_legacy_cutoff_unset" }
  if (args.orderCreatedAt < args.legacyCutoff) return { action: "do_not_send", reason: "autods_legacy_era_order_needs_check" }
  return { action: "send" }
}

/** Optional adapter (none implemented until AutoDS confirms a search by `sell_site_order_id`). Must not throw for absent. */
export type AutoDsLookupAdapter = (ourOrderId: string) => Promise<AutoDsLookup>
let adapter: AutoDsLookupAdapter | null = null
export function setAutoDsLookupAdapter(a: AutoDsLookupAdapter | null): void {
  adapter = a
}
export async function runAutoDsLookup(ourOrderId: string): Promise<AutoDsLookup | null> {
  if (!adapter) return null
  try {
    return await adapter(ourOrderId)
  } catch (e) {
    return { kind: "error", detail: e instanceof Error ? e.message : String(e) }
  }
}
