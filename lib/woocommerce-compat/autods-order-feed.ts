import type { Prisma } from "@prisma/client"

import { whereOrderPurchasable } from "@/lib/orders/order-write-guard"
import { supplierPurchaseDecision } from "@/lib/supplier-purchase/policy"

/**
 * WHICH orders the WooCommerce-compatible feed (`GET /wp-json/wc/v3/orders`, `GET …/orders/:id`) may show AutoDS.
 * Pure. AutoDS imports what this feed lists and BUYS it on its side, so the feed is a supplier-purchase path: it obeys
 * the same lock as `submitPaidOrderToAutoDS` (A's cross-review of #76, D4 — it used to list `status = paid` orders,
 * or ANY status the caller asked for, `?status=refunded` included, behind a single flag).
 *
 * null = nothing may be exposed. Exposed only when ALL hold — the security does not rest on one flag being right:
 *   - the legacy opt-in `AUTODS_WOOCOMMERCE_EXPOSE_ORDERS` is exactly "1";
 *   - the supplier-purchase policy allows the `autods` channel (master switch + channel listed + quota);
 *   - the caller asks for `processing` (Woo's "paid, to fulfil") or nothing / `any` — any other status → nothing;
 * and each order must be (where clause): still purchasable by the order → money state machine
 * (`whereOrderPurchasable`, A, proven equal to `ordersBlockingSupplierPurchase` — refunded, cancelled, disputed, never
 * paid are excluded whatever their spelling), `paid` (not yet fulfilling / shipped), without an AutoDS order yet, of an
 * AutoDS product (same eligibility as the create path), and physical.
 */
export function autodsOrderFeedWhere(
  env: Record<string, string | undefined>,
  requestedStatus: string | null | undefined,
): Prisma.OrderWhereInput | null {
  if (env.AUTODS_WOOCOMMERCE_EXPOSE_ORDERS !== "1") return null
  if (!supplierPurchaseDecision(env, "autods").allowed) return null
  const status = (requestedStatus ?? "").trim().toLowerCase()
  if (status !== "" && status !== "processing" && status !== "any") return null
  const anySource = env.AUTODS_ALLOW_ANY_SOURCE_PRODUCT_ID === "1"
  return {
    AND: [
      whereOrderPurchasable(),
      { status: "paid", autodsOrderId: null },
      { OR: [{ listingKindSnapshot: null }, { listingKindSnapshot: "PHYSICAL" }] },
      {
        product: anySource
          ? { sourceProductId: { not: null } }
          : { sourceProductId: { not: null }, importSource: { equals: "autods", mode: "insensitive" } },
      },
    ],
  }
}
