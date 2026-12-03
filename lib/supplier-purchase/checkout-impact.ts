/**
 * EXACT checkout impact of a supplier-purchase policy: which live products the checkout gate would refuse, why
 * (which closed channel), and the sales at stake. Uses the gate's OWN decision (decideLineDeliverability) on the
 * gate's OWN dependency lookup, so the report and the checkout can never disagree — unlike the SQL upper bound in
 * impact.ts. Pure: the dependency lookup and the sales are injected. Read-only by construction.
 */
import { decideLineDeliverability, type PurchaseDependency } from "@/lib/checkout/deliverability"
import { SUPPLIER_PURCHASE_CHANNEL_IDS, type SupplierPurchaseChannel } from "@/lib/supplier-purchase/policy"

export type ProductSales = { orders: number; cents: number }
export type CheckoutImpact = {
  scanned: number
  deliverable: number
  refused: number
  /** Lookup failed: refused at checkout too (fail-closed), listed so a human can look. */
  unknown: string[]
  /** For each channel: products that would become payable again if ONLY this channel were opened. */
  byChannel: Record<SupplierPurchaseChannel, { products: number; sales: ProductSales }>
  refusedSales: ProductSales
  /** The refused products with the most sales over the window, for a manual decision. */
  top: Array<{ productId: string; closedChannels: SupplierPurchaseChannel[]; sales: ProductSales }>
}

export async function computeCheckoutImpact(args: {
  productIds: string[]
  env: Record<string, string | undefined>
  loadDependencies: (productId: string) => Promise<PurchaseDependency[] | null>
  salesOf: (productIds: string[]) => Promise<Map<string, ProductSales>>
  topN?: number
}): Promise<CheckoutImpact> {
  const byChannel = Object.fromEntries(
    SUPPLIER_PURCHASE_CHANNEL_IDS.map((c) => [c, { products: 0, sales: { orders: 0, cents: 0 } }]),
  ) as CheckoutImpact["byChannel"]
  const refusedRows: Array<{ productId: string; closedChannels: SupplierPurchaseChannel[] }> = []
  const unknown: string[] = []
  let deliverable = 0
  for (const productId of args.productIds) {
    const deps = await args.loadDependencies(productId)
    const verdict = decideLineDeliverability(deps, args.env)
    if (verdict.deliverable) deliverable++
    else if (verdict.reason === "fulfillment_unknown") unknown.push(productId)
    else refusedRows.push({ productId, closedChannels: verdict.closedChannels })
  }
  const sales = await args.salesOf([...refusedRows.map((r) => r.productId), ...unknown])
  const zero: ProductSales = { orders: 0, cents: 0 }
  const refusedSales = { orders: 0, cents: 0 }
  for (const id of [...refusedRows.map((r) => r.productId), ...unknown]) {
    const s = sales.get(id) ?? zero
    refusedSales.orders += s.orders
    refusedSales.cents += s.cents
  }
  for (const r of refusedRows) {
    // Opening a single channel unblocks the product only if it was the ONLY closed one.
    if (r.closedChannels.length === 1) {
      const c = byChannel[r.closedChannels[0]!]
      const s = sales.get(r.productId) ?? zero
      c.products++
      c.sales.orders += s.orders
      c.sales.cents += s.cents
    }
  }
  const top = refusedRows
    .map((r) => ({ ...r, sales: sales.get(r.productId) ?? zero }))
    .sort((a, b) => b.sales.cents - a.sales.cents || a.productId.localeCompare(b.productId))
    .slice(0, args.topN ?? 20)
  return {
    scanned: args.productIds.length,
    deliverable,
    refused: refusedRows.length + unknown.length,
    unknown,
    byChannel,
    refusedSales,
    top,
  }
}
