import type Stripe from "stripe"
import { captureException } from "@sentry/nextjs"

import { AliExpressClient } from "@/lib/aliexpress-open-api"
import { isAeDryRun } from "@/lib/fulfillment/ae-dry-run"
import { placeAliExpressDsOrder } from "@/lib/fulfillment/ae-ds-order"
import { isSupplierPurchaseGuardError } from "@/lib/supplier-purchase/guard.server"
import { anySupplierPurchaseAllowed, supplierPurchaseDecision } from "@/lib/supplier-purchase/policy"
import { enqueueAutoBuyJob } from "@/lib/fulfillment/bullmq/auto-buy.queue"
import { acquireAutoBuyRateLimit } from "@/lib/fulfillment/rate-limit"
import {
  autoBuyCardAmountCents,
  createAutoBuyVirtualCard,
  freezeAutoBuyVirtualCard,
  loadAutoBuyVirtualCardSecrets,
} from "@/lib/fulfillment/stripe-issuing-card"
import { parseShipping } from "@/lib/fulfillment/shipping-address"
import { mergeAeVariantMappingForOrder } from "@/lib/fulfillment/merge-ae-variant-mapping"
import { resolveManualSupplierSku } from "@/lib/fulfillment/resolve-manual-supplier-sku"
import { resolveSupplierSkuForOrder } from "@/lib/fulfillment/resolve-supplier-sku"
import { initiateMarketplaceRefundPipeline } from "@/lib/marketplace-refund-pipeline"
import { notifyOrderCancelled } from "@/lib/emails/notify-order-cancelled"
import { prisma } from "@/lib/prisma"
import { SHIPMENT_SNAPSHOT_SELECT, writeOrderShipment } from "@/lib/orders/guarded-shipment-write.server"
import { recordSupplierOrderPlaced, supplierOrderOnClosedOrderAlert } from "@/lib/orders/supplier-order-record.server"
import { ordersBlockingSupplierPurchase } from "@/lib/orders/order-write-guard"
import { opsWebhookAlert } from "@/lib/ops-webhook"
export const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 10 * 60 * 1000
export const MAX_DAILY_ORDERS = 1000
export const MAX_ORDER_VALUE_EUR = 500

function startOfTodayUtc(): Date {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d
}

/**
 * Early gate (before any FulfillmentLog / card / queue work): fail-closed, same policy as the purchase itself
 * (lib/supplier-purchase/policy.ts). The real lock is in each purchase call; this only avoids starting work that would
 * be refused.
 */
export function isAutoBuyDisabled(): boolean {
  return !supplierPurchaseDecision(process.env, "aliexpress").allowed
}

/** Engine / queue gate: is ANY supplier channel allowed to buy? */
export function isAnySupplierPurchaseAllowed(): boolean {
  return anySupplierPurchaseAllowed(process.env)
}

function logAutoBuy(metric: string, payload: Record<string, unknown>) {
  console.log("[auto-buy]", { metric, ...payload })
}

/** Idempotent FulfillmentLog rows for paid session lines with active SupplierLink. */
export async function enqueueAutoBuyForStripeSession(stripeSessionId: string): Promise<string[]> {
  if (isAutoBuyDisabled()) {
    logAutoBuy("disabled", { stripeSessionId })
    return []
  }

  const orders = await prisma.order.findMany({
    where: {
      OR: [{ stripeSessionId }, { stripeSessionId: { startsWith: `${stripeSessionId}:line:` } }],
      status: "paid",
    },
    include: {
      product: {
        include: {
          supplierLink: { include: { variantMappings: true } },
          productVariants: {
            select: {
              id: true,
              color: true,
              size: true,
              attributes: true,
              supplierSku: true,
              wholesalePriceCents: true,
            },
          },
        },
      },
      autoBuyLog: { select: { id: true, status: true, attempts: true } },
    },
    orderBy: { createdAt: "asc" },
  })

  const logIds: string[] = []

  for (const order of orders) {
    if (order.autoBuyLog) {
      logIds.push(order.autoBuyLog.id)
      if (
        order.autoBuyLog.status === "PENDING" ||
        (order.autoBuyLog.status === "FAILED" && order.autoBuyLog.attempts < MAX_ATTEMPTS)
      ) {
        await enqueueAutoBuyJob({ fulfillmentLogId: order.autoBuyLog.id }).catch((e) => {
          console.error("[auto-buy] re_enqueue_failed", {
            orderId: order.id,
            error: e instanceof Error ? e.message : String(e),
          })
        })
      }
      continue
    }

    const link = order.product.supplierLink
    if (!link?.isActive || !link.autoBuyEnabled) {
      if (!link) {
        await prisma.fulfillmentLog.upsert({
          where: { orderId: order.id },
          create: {
            orderId: order.id,
            orderItemId: order.id,
            status: "FAILED",
            errorMsg: "NO_SUPPLIER_LINK",
            attempts: 0,
          },
          update: {},
        })
        logAutoBuy("no_supplier_link", { orderId: order.id })
      }
      continue
    }

    const log = await prisma.fulfillmentLog.create({
      data: {
        orderId: order.id,
        orderItemId: order.id,
        status: "PENDING",
      },
    })
    logIds.push(log.id)
    logAutoBuy("log_created", { orderId: order.id, fulfillmentLogId: log.id })

    try {
      await enqueueAutoBuyJob({ fulfillmentLogId: log.id })
    } catch (e) {
      console.error("[auto-buy] queue_enqueue_failed", {
        orderId: order.id,
        error: e instanceof Error ? e.message : String(e),
      })
      captureException(e, { tags: { module: "auto-buy" }, extra: { orderId: order.id } })
    }
  }

  return logIds
}

export async function triggerAutoBuyForPaymentIntent(pi: Stripe.PaymentIntent): Promise<void> {
  if (isAutoBuyDisabled() || pi.metadata?.flow === "blind_dropship") return

  const orders = await prisma.order.findMany({
    where: { stripePaymentIntentId: pi.id, status: "paid" },
    select: { stripeSessionId: true },
    distinct: ["stripeSessionId"],
  })

  const sessions = new Set<string>()
  for (const o of orders) {
    const base = o.stripeSessionId.split(":line:")[0] ?? o.stripeSessionId
    sessions.add(base)
  }

  for (const sessionId of sessions) {
    await enqueueAutoBuyForStripeSession(sessionId)
  }
}

export async function processAutoBuyFulfillmentLog(fulfillmentLogId: string): Promise<void> {
  if (isAutoBuyDisabled()) return

  const rate = await acquireAutoBuyRateLimit()
  if (!rate.ok) {
    await enqueueAutoBuyJob({ fulfillmentLogId }, { delayMs: rate.retryAfterMs })
    return
  }

  const log = await prisma.fulfillmentLog.findUnique({
    where: { id: fulfillmentLogId },
    include: {
      order: {
        select: {
          id: true,
          status: true,
          paymentSettlementStatus: true,
          variantLabel: true,
          quantity: true,
          shippingAddress: true,
          totalCents: true,
          sellingPriceCents: true,
          supplierFeeCents: true,
          affiliateFeeCents: true,
          aeWholesaleCents: true,
          product: {
            include: {
              supplierLink: { include: { variantMappings: true } },
              productVariants: {
                select: {
                  id: true,
                  color: true,
                  size: true,
                  attributes: true,
                  supplierSku: true,
                  wholesalePriceCents: true,
                },
              },
            },
          },
        },
      },
    },
  })

  if (!log) return
  if (log.status === "BOUGHT" || log.status === "REFUNDED") return

  // Already placed via /api/orders/[id]/fulfill or order.paid worker
  const existingSupplierOrderId = await prisma.order.findUnique({
    where: { id: log.orderId },
    select: { supplierOrderId: true },
  })
  if (existingSupplierOrderId?.supplierOrderId) {
    await prisma.fulfillmentLog.update({
      where: { id: log.id },
      data: {
        status: "BOUGHT",
        aeOrderId: existingSupplierOrderId.supplierOrderId,
        errorMsg: null,
      },
    })
    logAutoBuy("already_supplier_ordered", {
      orderId: log.orderId,
      supplierOrderIdTail: existingSupplierOrderId.supplierOrderId.slice(-6),
    })
    return
  }

  // Step 4: money first — never create a virtual card nor ask AliExpress for an order that is closed / never paid /
  // disputed (the purchase guard would refuse it too, but only after the card exists, and failAutoBuy would then start
  // the stock-out refund pipeline on an order that is already refunded). Terminal: no retry, no refund.
  const blocked = ordersBlockingSupplierPurchase([{ id: log.orderId, status: log.order.status, paymentSettlementStatus: log.order.paymentSettlementStatus }])[0]
  if (blocked) {
    await prisma.fulfillmentLog.update({
      where: { id: log.id },
      data: { status: "FAILED", errorMsg: `ORDER_NOT_PURCHASABLE:${blocked.reason}` },
    })
    logAutoBuy("order_not_purchasable", { orderId: log.orderId, reason: blocked.reason })
    return
  }

  const todayOrders = await prisma.fulfillmentLog.count({
    where: {
      status: "BOUGHT",
      createdAt: { gte: startOfTodayUtc() },
      NOT: { aeOrderId: { startsWith: "DRY_RUN_" } },
    },
  })

  if (todayOrders >= MAX_DAILY_ORDERS) {
    await prisma.fulfillmentLog.update({
      where: { id: fulfillmentLogId },
      data: {
        status: "FAILED",
        errorMsg: `DAILY_ORDER_LIMIT_REACHED: ${MAX_DAILY_ORDERS} commandes max`,
      },
    })
    logAutoBuy("daily_limit_reached", { fulfillmentLogId, todayOrders })
    throw new Error("DAILY_ORDER_LIMIT_REACHED")
  }

  const link = log.order.product.supplierLink
  const productAutoBuy =
    log.order.product.autoBuyEnabled || log.order.product.autoFulfill
  if (!link?.isActive || (!link.autoBuyEnabled && !productAutoBuy)) {
    await prisma.fulfillmentLog.update({
      where: { id: log.id },
      data: { status: "FAILED", errorMsg: "NO_SUPPLIER_LINK" },
    })
    return
  }

  const nextAttempt = log.attempts + 1
  await prisma.fulfillmentLog.update({
    where: { id: log.id },
    data: { status: "BUYING", attempts: nextAttempt },
  })

  const shippingAddress = parseShipping(log.order.shippingAddress)
  let resolvedSku = resolveSupplierSkuForOrder(
    {
      aeSkuId: link.aeSkuId,
      aePriceCents: link.aePriceCents,
      aeShippingCents: link.aeShippingCents,
    },
    link.variantMappings,
    {
      variantLabel: log.order.variantLabel,
      quantity: log.order.quantity,
    },
    log.order.product.productVariants
  )

  const manualSku = resolveManualSupplierSku(
    {
      supplierSku: log.order.product.supplierSku,
      supplierWholesaleCents: log.order.product.supplierWholesaleCents,
      variantMapping: log.order.product.variantMapping,
      productVariants: log.order.product.productVariants,
    },
    { variantLabel: log.order.variantLabel },
    link.aePriceCents,
    link.aeShippingCents
  )
  if (manualSku && (!resolvedSku.aeSkuId || resolvedSku.source === "unmatched")) {
    resolvedSku = manualSku
  }

  const { mapping: aeVariantMapping } = mergeAeVariantMappingForOrder({
    productVariantMapping: log.order.product.variantMapping,
    productVariants: log.order.product.productVariants,
    order: { variantLabel: log.order.variantLabel },
  })

  if (
    link.variantMappings.length > 0 &&
    (resolvedSku.source === "unmatched" || !resolvedSku.aeSkuId) &&
    !manualSku?.aeSkuId
  ) {
    await failAutoBuy(
      log.id,
      log.orderId,
      `VARIANT_SKU_UNMATCHED:${log.order.variantLabel ?? ""}`,
      nextAttempt
    )
    logAutoBuy("variant_sku_unmatched", {
      orderId: log.orderId,
      variantLabel: log.order.variantLabel,
      mappingCount: link.variantMappings.length,
    })
    return
  }

  const aeSkuId = resolvedSku.aeSkuId ?? link.aeSkuId
  const amountCents = autoBuyCardAmountCents(
    resolvedSku.aePriceCents,
    resolvedSku.aeShippingCents
  )

  const clientTotalCents =
    log.order.totalCents ??
    log.order.sellingPriceCents ??
    amountCents * log.order.quantity

  logAutoBuy("sku_resolved", {
    orderId: log.orderId,
    source: resolvedSku.source,
    aeSkuId,
    amountCents,
    clientTotalCents,
    supplierFeeCents: log.order.supplierFeeCents,
    affiliateFeeCents: log.order.affiliateFeeCents,
    aeWholesaleCents: log.order.aeWholesaleCents,
  })

  if (clientTotalCents > MAX_ORDER_VALUE_EUR * 100) {
    await prisma.fulfillmentLog.update({
      where: { id: fulfillmentLogId },
      data: {
        status: "FAILED",
        errorMsg: `ORDER_VALUE_TOO_HIGH: ${(clientTotalCents / 100).toFixed(2)}€ > ${MAX_ORDER_VALUE_EUR}€`,
      },
    })
    logAutoBuy("order_value_too_high", { fulfillmentLogId, clientTotalCents })
    throw new Error("ORDER_VALUE_TOO_HIGH")
  }

  if (isAeDryRun()) {
    await completeAutoBuyDryRun({
      fulfillmentLogId: log.id,
      orderId: log.orderId,
      aeSkuId,
      quantity: log.order.quantity,
      shippingName: shippingAddress.name ?? null,
      aeWholesaleCents: resolvedSku.aePriceCents * log.order.quantity,
    })
    return
  }

  let virtualCardId: string | null = log.virtualCardId
  let cardNumber = ""
  let cardExpMonth = 0
  let cardExpYear = 0
  let cardCvc = ""

  if (virtualCardId && !cardNumber) {
    const loaded = await loadAutoBuyVirtualCardSecrets(virtualCardId)
    if (loaded.ok) {
      cardNumber = loaded.number
      cardExpMonth = loaded.expMonth
      cardExpYear = loaded.expYear
      cardCvc = loaded.cvc
    }
  }

  if (!virtualCardId || !cardNumber) {
    const card = await createAutoBuyVirtualCard(amountCents)
    if (!card.ok) {
      await failAutoBuy(log.id, log.orderId, card.error, nextAttempt)
      return
    }
    virtualCardId = card.cardId
    cardNumber = card.number
    cardExpMonth = card.expMonth
    cardExpYear = card.expYear
    cardCvc = card.cvc
    await prisma.fulfillmentLog.update({
      where: { id: log.id },
      data: { virtualCardId },
    })
  }

  const ds = await placeAliExpressDsOrder({
    aeProductId: link.aeProductId,
    aeSkuId,
    quantity: log.order.quantity,
    shippingAddress,
    purchaseKeys: [`order:${log.orderId}`],
    purchasePath: "auto-buy",
  })

  let aeOrderId: string | null = null
  let aeTracking: string | null = null

  if (ds.ok) {
    aeOrderId = ds.aeOrderId
  } else if (virtualCardId && cardNumber && !ds.uncertain && !isSupplierPurchaseGuardError(ds.error)) {
    // Browser fallback ONLY after a clear refusal by the DS API: never after an uncertain answer (an order may exist)
    // nor after the purchase guard refused (policy off, already bought, in flight).
    const { runAliExpressBrowserCheckout } = await import("@/lib/fulfillment/ae-browser-checkout")
    const browser = await runAliExpressBrowserCheckout({
      aeUrl: link.aeUrl,
      aeSkuId,
      supplierUrl: log.order.product.sourceUrl ?? link.aeUrl,
      variantMapping: Object.keys(aeVariantMapping).length > 0 ? aeVariantMapping : null,
      quantity: log.order.quantity,
      shippingAddress,
      cardNumber,
      cardExpMonth,
      cardExpYear,
      cardCvc,
      purchaseKeys: [`order:${log.orderId}`],
      purchasePath: "auto-buy-browser",
    })
    if (!browser.ok) {
      await failAutoBuy(log.id, log.orderId, `${ds.error}; ${browser.error}`, nextAttempt, virtualCardId)
      return
    }
    aeOrderId = browser.aeOrderId
    aeTracking = browser.aeTracking
  } else {
    await failAutoBuy(log.id, log.orderId, ds.error, nextAttempt, virtualCardId)
    return
  }

  const boughtAt = new Date()
  const recorded = await prisma.$transaction(async (tx) => {
    await tx.fulfillmentLog.update({
      where: { id: log.id },
      data: {
        status: "BOUGHT",
        aeOrderId,
        aeTracking,
        errorMsg: null,
      },
    })
    const aeWholesaleSnapshot = Math.max(0, resolvedSku.aePriceCents * log.order.quantity)
    // Step 4: a refund / cancellation that landed during the purchase wins — the order is not re-opened as
    // "fulfilling", the AliExpress id is kept as a fact and a person is alerted (below).
    return recordSupplierOrderPlaced(tx, {
      orderId: log.orderId,
      supplierOrderId: aeOrderId,
      facts: {
        fulfilledAt: boughtAt,
        fulfillmentStatus: "ORDERED",
        supplierPreparingAt: boughtAt,
        aeWholesaleCents: log.order.aeWholesaleCents ?? aeWholesaleSnapshot,
      },
    })
  })

  if (virtualCardId) await freezeAutoBuyVirtualCard(virtualCardId)

  if (recorded.kind === "order_closed") {
    logAutoBuy("bought_for_closed_order", { orderId: log.orderId, aeOrderId, reason: recorded.reason })
    await opsWebhookAlert(supplierOrderOnClosedOrderAlert("auto-buy", log.orderId, aeOrderId, recorded.reason)).catch(() => {})
    return
  }

  logAutoBuy("bought", { orderId: log.orderId, aeOrderId, fulfillmentLogId: log.id })
  const { triggerOrderTransferRelease } = await import("@/lib/trigger-order-transfer-release")
  triggerOrderTransferRelease(log.orderId)
}

type AutoBuyDryRunInput = {
  fulfillmentLogId: string
  orderId: string
  aeSkuId: string | null
  quantity: number
  shippingName: string | null
  aeWholesaleCents?: number | null
}

/** Skip Stripe Issuing + AE order commit; mark log BOUGHT for pipeline testing. */
async function completeAutoBuyDryRun(input: AutoBuyDryRunInput): Promise<{ success: true; dryRun: true }> {
  const dryRunOrderId = `DRY_RUN_${Date.now()}`

  console.log("[auto-buy] DRY_RUN enabled - stopping before payment")
  console.log("[auto-buy] Would have paid with card •••• 0005")
  console.log("[auto-buy] Product:", input.aeSkuId, "Qty:", input.quantity)
  console.log("[auto-buy] Shipping to:", input.shippingName ?? "(unknown)")

  await prisma.$transaction(async (tx) => {
    await tx.fulfillmentLog.update({
      where: { id: input.fulfillmentLogId },
      data: {
        status: "BOUGHT",
        aeOrderId: dryRunOrderId,
        errorMsg: "DRY_RUN - payment skipped",
      },
    })
    const at = new Date()
    await recordSupplierOrderPlaced(tx, {
      orderId: input.orderId,
      supplierOrderId: dryRunOrderId,
      facts: {
        fulfilledAt: at,
        fulfillmentStatus: "ORDERED",
        supplierPreparingAt: at,
        ...(input.aeWholesaleCents != null && input.aeWholesaleCents > 0
          ? { aeWholesaleCents: input.aeWholesaleCents }
          : {}),
      },
    })
  })

  logAutoBuy("dry_run_complete", {
    fulfillmentLogId: input.fulfillmentLogId,
    orderId: input.orderId,
    aeOrderId: dryRunOrderId,
    aeSkuId: input.aeSkuId,
    quantity: input.quantity,
  })

  return { success: true, dryRun: true }
}

async function failAutoBuy(
  fulfillmentLogId: string,
  orderId: string,
  errorMsg: string,
  attempts: number,
  virtualCardId?: string | null
): Promise<void> {
  logAutoBuy("failed", { orderId, fulfillmentLogId, errorMsg, attempts })
  captureException(new Error(errorMsg), {
    tags: { module: "auto-buy" },
    extra: { orderId, fulfillmentLogId, attempts },
  })

  if (virtualCardId) await freezeAutoBuyVirtualCard(virtualCardId)

  await prisma.fulfillmentLog.update({
    where: { id: fulfillmentLogId },
    data: { status: "FAILED", errorMsg: errorMsg.slice(0, 2000) },
  })

  if (attempts < MAX_ATTEMPTS) {
    await enqueueAutoBuyJob({ fulfillmentLogId }, { delayMs: RETRY_DELAY_MS })
    return
  }

  const refund = await initiateMarketplaceRefundPipeline({
    orderId,
    source: "auto_buy_failure",
    reason: "requested_by_customer",
    metadata: { auto_buy: "stockout_after_retries" },
  })

  await prisma.fulfillmentLog.update({
    where: { id: fulfillmentLogId },
    data: {
      status: refund.ok ? "REFUNDED" : "FAILED",
      errorMsg: refund.ok ? "STOCKOUT_REFUNDED" : `REFUND_FAILED:${refund.error ?? refund.skipped}`,
    },
  })

  if (refund.ok) {
    await notifyOrderCancelled(orderId, {
      cancelReason: "Rupture stock fournisseur — remboursement en cours.",
      markRefunded: true,
    })
  }
}

export async function syncAutoBuyTracking(limit = 100): Promise<
  Array<{ fulfillmentLogId: string; updated: boolean; error?: string }>
> {
  const logs = await prisma.fulfillmentLog.findMany({
    where: {
      status: "BOUGHT",
      aeOrderId: { not: null },
      OR: [{ aeTracking: null }, { aeTracking: "" }],
    },
    take: limit,
    include: { order: { select: { id: true, customerEmail: true } } },
  })

  const results: Array<{ fulfillmentLogId: string; updated: boolean; error?: string }> = []

  for (const log of logs) {
    if (!log.aeOrderId) continue
    try {
      const tracking = await fetchAeTrackingPlaceholder(log.aeOrderId)
      if (!tracking) {
        results.push({ fulfillmentLogId: log.id, updated: false })
        continue
      }

      // Step 4: through the guarded shipment writer — never "shipped" on a refunded / cancelled / never-paid order,
      // never a delivered order moved back, first shipment claimed once (the payout release fires on that only).
      const snapshot = await prisma.order.findUnique({ where: { id: log.orderId }, select: SHIPMENT_SNAPSHOT_SELECT })
      if (!snapshot) {
        results.push({ fulfillmentLogId: log.id, updated: false, error: "order_not_found" })
        continue
      }
      const carrier = tracking.carrier ?? "AliExpress"
      // The log's tracking and the order's shipment are written together: a failed order write is retried next run.
      const outcome = await prisma.$transaction(async (tx) => {
        await tx.fulfillmentLog.update({
          where: { id: log.id },
          data: { aeTracking: tracking.number },
        })
        return writeOrderShipment(tx, {
          orderId: log.orderId,
          snapshot,
          isShipEvent: true,
          facts: { trackingNumber: tracking.number, trackingCarrier: carrier, fulfillmentStatus: "SHIPPED" },
          tracking: { trackingNumber: tracking.number, trackingCarrier: carrier },
          progressGuard: { fulfillmentStatus: { notIn: ["DELIVERED"] } },
        })
      })

      if (outcome.kind === "refused") {
        logAutoBuy("tracking_on_closed_order", { orderId: log.orderId, reason: outcome.reason })
        await opsWebhookAlert(
          `[auto-buy] AliExpress shipped order ${log.orderId} (${carrier} ${tracking.number}) but it is ${outcome.reason}: goods have left — recall or recover.`,
        ).catch(() => {})
        results.push({ fulfillmentLogId: log.id, updated: false, error: outcome.reason })
        continue
      }
      const updated = outcome.kind === "shipped" || outcome.kind === "facts_recorded"
      results.push({ fulfillmentLogId: log.id, updated })
      logAutoBuy("tracking_synced", { orderId: log.orderId, tracking: tracking.number, outcome: outcome.kind })
      if (outcome.kind === "shipped" && outcome.first) {
        const { triggerOrderTransferRelease } = await import("@/lib/trigger-order-transfer-release")
        triggerOrderTransferRelease(log.orderId)
      }
    } catch (e) {
      results.push({
        fulfillmentLogId: log.id,
        updated: false,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }

  return results
}

async function fetchAeTrackingPlaceholder(
  _aeOrderId: string
): Promise<{ number: string; carrier?: string } | null> {
  if (!AliExpressClient.isConfigured()) return null
  return null
}
