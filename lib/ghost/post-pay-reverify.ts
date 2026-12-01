import type Stripe from "stripe"

import { checkStock } from "@/lib/ghost/check-stock"
import { ensureGhostStockSchema } from "@/lib/ghost/ensure-ghost-schema"
import { GHOST_STOCK15_COUPON } from "@/lib/ghost/types"
import { readResendDeliveryConfig, sendResendEmail } from "@/lib/emails/resend-delivery"
import { getStripeClient } from "@/lib/stripe"
import { findOrderIdsForCheckoutSession } from "@/lib/stripe-marketplace-commission-split"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import { isPrismaMissingColumnError } from "@/lib/prisma-missing-column"
import { prisma } from "@/lib/prisma"

const ghostProductSelect = {
  id: true,
  name: true,
  supplierUrl: true,
  supplierSource: true,
  supplierProductId: true,
  sourceUrl: true,
  importSource: true,
  aliexpressProductId: true,
  lastPriceSupplier: true,
  basePriceCents: true,
  stock: true,
} as const

const productSelectWithoutGhost = {
  id: true,
  name: true,
  sourceUrl: true,
  importSource: true,
  aliexpressProductId: true,
  basePriceCents: true,
  stock: true,
} as const

function padGhostProductFields<T extends Record<string, unknown>>(product: T) {
  return {
    supplierUrl: null as string | null,
    supplierSource: null as string | null,
    supplierProductId: null as string | null,
    lastPriceSupplier: null,
    ...product,
  }
}

export class GhostRefundFailedError extends Error {
  constructor(
    readonly sessionId: string,
    readonly productId: string,
    readonly cause_: string,
  ) {
    super(`ghost_oos_refund_failed:${sessionId}:${productId}:${cause_}`.slice(0, 500))
    this.name = "GhostRefundFailedError"
  }
}

/**
 * Re-vérif Ghost après paiement, avant fulfill.
 * Si OOS → refund PI + email + skip fulfill. Si le remboursement échoue → GhostRefundFailedError (le webhook est rejoué).
 */
export async function ghostReverifyBeforeFulfill(
  session: Stripe.Checkout.Session
): Promise<{ refunded: boolean }> {
  await ensureGhostStockSchema()

  const orderIds = await findOrderIdsForCheckoutSession(session.id)

  async function loadOrdersWithGhost() {
    if (orderIds.length === 0) return []
    return prisma.order.findMany({
      where: { id: { in: orderIds } },
      select: {
        id: true,
        productId: true,
        customerEmail: true,
        product: { select: ghostProductSelect },
      },
    })
  }

  async function loadOrdersWithoutGhost() {
    if (orderIds.length === 0) return []
    const rows = await prisma.order.findMany({
      where: { id: { in: orderIds } },
      select: {
        id: true,
        productId: true,
        customerEmail: true,
        product: { select: productSelectWithoutGhost },
      },
    })
    return rows.map((o) => ({
      ...o,
      product: o.product ? padGhostProductFields(o.product) : o.product,
    }))
  }

  let orders: Awaited<ReturnType<typeof loadOrdersWithGhost>>
  try {
    orders = await loadOrdersWithGhost()
  } catch (error: unknown) {
    if (!isPrismaMissingColumnError(error)) throw error
    console.log("[ghost-webhook]", {
      result: "ghost_p2022_retry",
      sessionId: session.id,
      error: error instanceof Error ? error.message : String(error),
    })
    await ensureGhostStockSchema({ force: true })
    try {
      orders = await loadOrdersWithGhost()
    } catch (retryError: unknown) {
      if (!isPrismaMissingColumnError(retryError)) throw retryError
      console.log("[ghost-webhook]", {
        result: "ghost_select_fallback",
        sessionId: session.id,
      })
      orders = (await loadOrdersWithoutGhost()) as typeof orders
    }
  }

  // Session may not have PENDING orders yet — resolve from metadata
  let products = orders.map((o) => o.product).filter(Boolean)
  if (products.length === 0) {
    const apId =
      session.metadata?.affiliateProductId?.trim() ||
      session.metadata?.productId?.trim() ||
      ""
    if (apId) {
      try {
        const listing = await prisma.affiliateProduct.findUnique({
          where: { id: apId },
          select: { product: { select: ghostProductSelect } },
        })
        if (listing?.product) products = [listing.product]
      } catch (error: unknown) {
        if (!isPrismaMissingColumnError(error)) throw error
        await ensureGhostStockSchema({ force: true })
        try {
          const listing = await prisma.affiliateProduct.findUnique({
            where: { id: apId },
            select: { product: { select: ghostProductSelect } },
          })
          if (listing?.product) products = [listing.product]
        } catch (retryError: unknown) {
          if (!isPrismaMissingColumnError(retryError)) throw retryError
          console.log("[ghost-webhook]", {
            result: "ghost_listing_fallback",
            sessionId: session.id,
            apId,
          })
          const listing = await prisma.affiliateProduct.findUnique({
            where: { id: apId },
            select: { product: { select: productSelectWithoutGhost } },
          })
          if (listing?.product) products = [padGhostProductFields(listing.product)]
        }
      }
    }
  }

  for (const product of products) {
    if (!product) continue
    const stock = await checkStock(product)
    if (stock.status !== "out_of_stock") continue

    const pi =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : session.payment_intent?.id

    // The buyer is told "refunded" and the order is NOT fulfilled only once Stripe has accepted the refund. Before,
    // a failed refund (Stripe error, network) was only logged: the buyer was charged, received a "remboursement
    // instantané" email, and nothing was fulfilled nor refunded. Now a refund that cannot be made THROWS: the webhook
    // is recorded failed and Stripe retries it (same idempotency key → never two refunds); on the retry, a product back
    // in stock is simply fulfilled.
    if (!pi) {
      void opsWebhookAlert(`[Ghost] OOS after payment but no payment_intent to refund session=${session.id}`)
      throw new GhostRefundFailedError(session.id, product.id, "no_payment_intent")
    }
    try {
      const stripe = getStripeClient()
      await stripe.refunds.create(
        { payment_intent: pi, reason: "requested_by_customer" },
        { idempotencyKey: `ghost-oos-refund:${session.id}:${product.id}` }
      )
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      console.error("[ghost-webhook]", { result: "refund_failed", sessionId: session.id, productId: product.id, error })
      void opsWebhookAlert(`[Ghost] OOS refund FAILED session=${session.id} product=${product.id} — webhook will retry`)
      throw new GhostRefundFailedError(session.id, product.id, error)
    }

    const email =
      orders.find((o) => o.productId === product.id)?.customerEmail ||
      session.customer_details?.email ||
      session.customer_email ||
      null

    if (email) {
      const config = readResendDeliveryConfig()
      if (config) {
        await sendResendEmail({
          context: "ghost-oos-refund",
          config,
          intendedTo: email,
          subject: `Rupture — remboursement + code ${GHOST_STOCK15_COUPON}`,
          html: `<p>Le produit <strong>${product.name}</strong> est en rupture chez le fournisseur.</p>
<p>Nous avons déclenché un <strong>remboursement instantané</strong>.</p>
<p>Code promo : <strong>${GHOST_STOCK15_COUPON}</strong> (−15%).</p>`,
        })
      }
    }

    void opsWebhookAlert(
      `[Ghost] OOS post-pay refund session=${session.id} product=${product.id}`
    )
    console.log("[ghost-webhook]", {
      sessionId: session.id,
      productId: product.id,
      result: "refunded_oos",
    })
    return { refunded: true }
  }

  return { refunded: false }
}
