import type { EnvBag } from "@/lib/env-bag"

/**
 * Should saving a supplier product (POST /api/supplier/products, PUT /api/supplier/products/[id]) automatically send the
 * product's source URL to the China buying agent (Superbuy / Anovabuy `routeChinaBuy`)?
 *
 * Owner decision 2026-12-04: external sourcing (AliExpress, CJ, buying agents…) is set aside until the supplier
 * connectors are built; launch relies on suppliers who list THEIR OWN products. With an agent API key configured, the
 * save hook calls the agent's routing endpoint (`/v1/purchase/route`, `/v1/items/route`) as a side effect of a product
 * save — an outbound commercial call no supplier explicitly asked for at that moment.
 *
 * So the hook is a module behind a switch, OFF unless `CHINA_BUY_ROUTE_ON_PRODUCT_SAVE` is exactly `1` or `true`.
 * The explicit paths are unchanged: the supplier's own "route to agent" action (`POST /api/supplier/china-buy`),
 * `POST /api/import-china`, and the per-order trigger.
 */
export function isChinaBuyRouteOnProductSaveEnabled(env: EnvBag = process.env): boolean {
  const raw = env.CHINA_BUY_ROUTE_ON_PRODUCT_SAVE?.trim().toLowerCase()
  return raw === "1" || raw === "true"
}
