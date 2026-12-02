"use client"

import { addToBuyerCart, type AddToBuyerCartInput } from "@/lib/cart-add-client"
import { clientNavigateOrAssign } from "@/lib/client-navigate.client"
import { readListingPurchasability } from "@/lib/commerce/listing-purchasability"
import {
  fastCheckoutRedirected,
  startFastCheckout,
  type FastCheckoutBody,
} from "@/lib/fast-checkout-client"

export type BuyNowWithoutLoginMeta = Pick<
  AddToBuyerCartInput,
  "title" | "price" | "imageUrl" | "sellerName" | "selectedColor" | "selectedSize"
> & { productId: string }

export type BuyNowOutOfStockPayload = {
  productName?: string
  alternatives?: Array<{
    affiliateProductId: string
    title: string
    image: string | null
    priceCents: number
    href: string
  }>
  coupon?: string
}

export type BuyNowOutcome =
  | "stripe"
  | "cart"
  | "error"
  | { kind: "out_of_stock"; payload: BuyNowOutOfStockPayload }
  /**
   * The server refused to charge because this product cannot be delivered right now (supplier channel closed, #35/#76).
   * Retrying or going through the cart cannot help — the product is NOT added to the cart.
   */
  | { kind: "temporarily_unavailable" }

/**
 * Stripe checkout once the buyer is identified (CUSTOMER session).
 * Guests: use `useBuyNowWithIdentity` to collect email/phone + cashback account first.
 */
export async function buyNowWithoutLogin(
  body: FastCheckoutBody,
  productMeta: BuyNowWithoutLoginMeta
): Promise<BuyNowOutcome> {
  const listingId = body.productId?.trim() || body.affiliateProductId?.trim() || productMeta.productId

  async function fallbackToCart(): Promise<"cart" | "error"> {
    const add = await addToBuyerCart({
      ...productMeta,
      productId: listingId,
      qty: body.qty ?? 1,
    })
    if (add.ok) {
      clientNavigateOrAssign("/cart?checkout=1")
      return "cart"
    }
    return "error"
  }

  const result = await startFastCheckout(body)
  if (fastCheckoutRedirected(result)) return "stripe"

  if (!result.ok && result.status === "out_of_stock") {
    return {
      kind: "out_of_stock",
      payload: {
        productName: result.productName,
        alternatives: result.alternatives,
        coupon: result.coupon,
      },
    }
  }

  // A refused payment is not always a reason to fall back to the cart: if the product cannot be delivered right now,
  // putting it in the cart only moves the same refusal one screen further. The code is read when the client still
  // carries it; otherwise the advisory endpoint is asked again (fresh) — "unknown" keeps the previous behaviour.
  if (!result.ok && result.status === "error") {
    const refusedAsUnavailable =
      result.message === "PRODUCT_TEMPORARILY_UNAVAILABLE" ||
      (await readListingPurchasability(listingId, fetch, Date.now(), { fresh: true })) === "temporarily_unavailable"
    if (refusedAsUnavailable) return { kind: "temporarily_unavailable" }
  }

  const cart = await fallbackToCart()
  if (cart === "cart") return "cart"

  console.error("[guest-buy-now]", {
    listingId,
    result: "failed",
    checkoutError: result.ok ? null : result.message,
  })
  return "error"
}
