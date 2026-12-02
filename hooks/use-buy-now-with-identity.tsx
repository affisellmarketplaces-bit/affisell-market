"use client"

import { useTranslations } from "next-intl"
import { useCallback, useRef, useState } from "react"

import {
  CartCheckoutIdentitySheet,
  type CheckoutIdentityPayload,
} from "@/components/cart/cart-checkout-identity-sheet"
import { useCheckoutHandoff } from "@/hooks/use-checkout-handoff"
import { fetchBuyerSessionSnapshot } from "@/lib/buyer-session-client"
import { buyNowFeedbackKey } from "@/lib/commerce/buy-now-feedback"
import {
  buyNowWithoutLogin,
  type BuyNowOutcome,
  type BuyNowWithoutLoginMeta,
} from "@/lib/guest-buy-now-client"
import type { FastCheckoutBody } from "@/lib/fast-checkout-client"

type PendingBuyNow = {
  body: FastCheckoutBody
  meta: BuyNowWithoutLoginMeta
}

export function useBuyNowWithIdentity() {
  const [identityOpen, setIdentityOpen] = useState(false)
  const [checkoutPayload, setCheckoutPayload] = useState<CheckoutIdentityPayload | null>(null)
  const pendingRef = useRef<PendingBuyNow | null>(null)
  const { overlay: checkoutHandoff, beginHandoff, endHandoff } = useCheckoutHandoff()
  const tErrors = useTranslations("checkoutErrors")

  /** Never leave a failed one-tap buy silent (see lib/commerce/buy-now-feedback.ts). */
  const announce = useCallback(
    async (outcome: BuyNowOutcome) => {
      const key = buyNowFeedbackKey(outcome)
      if (!key) return
      const { toast } = await import("sonner")
      toast.error(tErrors(key))
    },
    [tErrors]
  )

  const runBuyNow = useCallback(
    async (body: FastCheckoutBody, meta: BuyNowWithoutLoginMeta) => {
      beginHandoff("redirecting")
      const outcome = await buyNowWithoutLogin(body, meta)
      if (outcome !== "stripe") {
        endHandoff()
      }
      return outcome
    },
    [beginHandoff, endHandoff]
  )

  const buyNow = useCallback(
    async (
      body: FastCheckoutBody,
      meta: BuyNowWithoutLoginMeta,
      /**
       * `caller`: the caller shows its own feedback (product page: stock-out modal; swipe: its toasts). Default `hook`:
       * this hook tells the shopper why the buy did not go through. After the identity sheet the hook always does —
       * no caller is awaiting that outcome.
       */
      options: { feedback?: "hook" | "caller" } = {}
    ): Promise<BuyNowOutcome | "needs_identity"> => {
      const session = await fetchBuyerSessionSnapshot()
      if (!session.isCustomerBuyer) {
        pendingRef.current = { body, meta }
        setCheckoutPayload(body as CheckoutIdentityPayload)
        setIdentityOpen(true)
        return "needs_identity"
      }
      const outcome = await runBuyNow(body, meta)
      if (options.feedback !== "caller") void announce(outcome)
      return outcome
    },
    [announce, runBuyNow]
  )

  const onIdentified = useCallback(async () => {
    setIdentityOpen(false)
    setCheckoutPayload(null)
    const pending = pendingRef.current
    pendingRef.current = null
    if (!pending) return
    const outcome = await runBuyNow(pending.body, pending.meta)
    console.log("[buy-now-identity]", {
      listingId: pending.meta.productId,
      result: typeof outcome === "string" ? outcome : outcome.kind,
    })
    void announce(outcome)
  }, [announce, runBuyNow])

  const closeIdentity = useCallback(() => {
    setIdentityOpen(false)
    setCheckoutPayload(null)
    pendingRef.current = null
  }, [])

  const identitySheet = (
    <>
      {checkoutHandoff}
      <CartCheckoutIdentitySheet
        open={identityOpen}
        onClose={closeIdentity}
        onIdentified={onIdentified}
        checkoutPayload={checkoutPayload}
      />
    </>
  )

  return { buyNow, identitySheet, identityOpen }
}
