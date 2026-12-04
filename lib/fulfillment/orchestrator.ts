import { runAfterResponse } from "@/lib/after-response"
import {
  FulfillmentGroupStatus,
  FulfillmentStatus,
  IntegrationProvider,
  IntegrationStatus,
  type Prisma,
} from "@prisma/client"

import { dispatchMerchantOrderAlerts } from "@/lib/emails/dispatch-merchant-order-alerts"
import { notifyMarketplaceOrderShipped } from "@/lib/emails/notify-order-shipped"
import { parseShipping } from "@/lib/fulfillment/shipping-address"
import { createShopifyFulfillmentOrder } from "@/lib/fulfillment/providers/shopify-fulfill.provider"
import { createWooFulfillmentOrder } from "@/lib/fulfillment/providers/woo-fulfill.provider"
import {
  fulfillmentEligibleStatuses,
  isFulfillmentEligibleStatus,
  type FulfillmentOrderMode,
} from "@/lib/fulfillment/order-eligible-statuses"
import {
  resolveBaseStripeSessionId,
  stripeSessionOrderWhere,
} from "@/lib/fulfillment/stripe-session-id"
import { recordOrderTrackingEvent } from "@/lib/order-tracking-event"
import {
  isNeonEngineNotReadyError,
  isRetryablePrismaConnectionError,
  prismaErrorMessage,
} from "@/lib/prisma-connection-error"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import { SHIPMENT_SNAPSHOT_SELECT, writeOrderShipment, type ShipmentWriteOutcome } from "@/lib/orders/guarded-shipment-write.server"
import { ordersBlockingSupplierPurchase, whereOrderAccepts } from "@/lib/orders/order-write-guard"
import { fulfillmentPrisma, prisma } from "@/lib/prisma"
import { carrierTrackingUrl } from "@/lib/buyer-carrier-tracking"

const MAX_AUTO_BUY_ATTEMPTS = 3
const FULFILLMENT_TX_TIMEOUT_MS = 10_000
const FULFILLMENT_WRITE_RETRIES = 3

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isFulfillmentWriteRetryable(error: unknown): boolean {
  return isNeonEngineNotReadyError(error) || isRetryablePrismaConnectionError(error)
}

async function withFulfillmentWriteRetry<T>(
  label: string,
  fn: () => Promise<T>,
  options?: { attempts?: number }
): Promise<T> {
  const attempts = options?.attempts ?? FULFILLMENT_WRITE_RETRIES
  let lastError: unknown

  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (!isFulfillmentWriteRetryable(error) || attempt >= attempts - 1) {
        throw error
      }

      const delayMs = isNeonEngineNotReadyError(error) ? 500 * 2 ** attempt : 500 * (attempt + 1)
      console.warn("[fulfillment] prisma retry", {
        label,
        attempt: attempt + 1,
        maxAttempts: attempts,
        delayMs,
        error: prismaErrorMessage(error),
      })
      await sleep(delayMs)
      try {
        await fulfillmentPrisma.$connect()
      } catch {
        /* next attempt */
      }
    }
  }

  throw lastError
}

type OrderWithProduct = Prisma.OrderGetPayload<{
  include: {
    product: {
      select: {
        id: true
        name: true
        externalId: true
        sourceSkuId: true
        sourceIntegrationId: true
        externalProvider: true
        importSource: true
      }
    }
  }
}>

function logFulfillment(metric: string, payload: Record<string, unknown>) {
  console.log("[fulfillment-orchestrator]", { metric, ...payload })
}

async function loadSessionOrdersForFulfillment(
  stripeSessionId: string,
  mode: FulfillmentOrderMode
) {
  const base = resolveBaseStripeSessionId(stripeSessionId)
  const statuses = fulfillmentEligibleStatuses(mode)
  return prisma.order.findMany({
    where: {
      ...stripeSessionOrderWhere(base),
      status: { in: [...statuses] },
    },
    include: {
      product: {
        select: {
          id: true,
          name: true,
          externalId: true,
          sourceSkuId: true,
          sourceIntegrationId: true,
          externalProvider: true,
          importSource: true,
        },
      },
    },
    orderBy: { createdAt: "asc" },
  })
}

async function resolveIntegrationForProduct(
  product: OrderWithProduct["product"],
  supplierId: string
) {
  if (product.sourceIntegrationId) {
    const row = await prisma.supplierIntegration.findFirst({
      where: {
        id: product.sourceIntegrationId,
        userId: supplierId,
        enabled: true,
        status: IntegrationStatus.CONNECTED,
      },
    })
    if (row) return row
  }

  const provider =
    product.externalProvider ??
    (product.importSource === "woocommerce-sync"
      ? IntegrationProvider.WOOCOMMERCE
      : product.importSource === "shopify-sync"
        ? IntegrationProvider.SHOPIFY
        : null)

  if (!provider) return null

  return prisma.supplierIntegration.findFirst({
    where: {
      userId: supplierId,
      provider,
      enabled: true,
      status: IntegrationStatus.CONNECTED,
    },
    orderBy: { updatedAt: "desc" },
  })
}

function buildShopifyLines(orders: OrderWithProduct[]) {
  return orders.map((order) => ({
    orderId: order.id,
    productExternalId: order.product.externalId,
    variantExternalId: order.product.sourceSkuId,
    quantity: order.quantity,
    title: order.product.name,
  }))
}

function buildWooLines(orders: OrderWithProduct[]) {
  return orders.map((order) => ({
    orderId: order.id,
    productExternalId: order.product.externalId,
    quantity: order.quantity,
    title: order.product.name,
  }))
}

async function recalcOrderFulfillmentStatus(orderIds: string[]): Promise<void> {
  if (orderIds.length === 0) return

  const items = await prisma.fulfillmentItem.findMany({
    where: { orderId: { in: orderIds } },
    include: { fulfillmentGroup: { select: { status: true } } },
  })

  const byOrder = new Map<string, FulfillmentGroupStatus[]>()
  for (const item of items) {
    const list = byOrder.get(item.orderId) ?? []
    list.push(item.fulfillmentGroup.status)
    byOrder.set(item.orderId, list)
  }

  for (const orderId of orderIds) {
    const statuses = byOrder.get(orderId) ?? []
    let fulfillmentStatus: FulfillmentStatus = "PENDING"
    if (statuses.every((s) => s === "DELIVERED")) {
      fulfillmentStatus = "DELIVERED"
    } else if (statuses.every((s) => s === "SHIPPED" || s === "DELIVERED")) {
      fulfillmentStatus = "SHIPPED"
    } else if (statuses.some((s) => s === "SHIPPED" || s === "DELIVERED")) {
      fulfillmentStatus = "PARTIAL"
    } else if (statuses.some((s) => s === "AWAITING_SHIPMENT" || s === "AUTO_BUYING")) {
      fulfillmentStatus = "ORDERED"
    } else if (statuses.some((s) => s === "FAILED")) {
      fulfillmentStatus = "FAILED"
    } else if (statuses.some((s) => s === "PENDING")) {
      fulfillmentStatus = "MANUAL_REQUIRED"
    }

    // Shipping facts only while the order is open (a refunded / cancelled order keeps its fulfilment status).
    await prisma.order.updateMany({
      where: whereOrderAccepts("shipment_facts", orderId),
      data: { fulfillmentStatus },
    })
  }
}

export class FulfillmentOrchestrator {
  /** Idempotent split + queue auto-buy for all paid lines in checkout session. */
  async onOrderCreated(
    orderId: string,
    options?: { skipAutoBuy?: boolean; mode?: FulfillmentOrderMode }
  ): Promise<{ groupIds: string[] }> {
    const mode = options?.mode ?? "checkout"
    const seed = await prisma.order.findUnique({
      where: { id: orderId },
      select: { stripeSessionId: true, status: true },
    })
    if (!seed || !isFulfillmentEligibleStatus(seed.status, mode)) {
      logFulfillment("skip_not_eligible", {
        orderId,
        status: seed?.status ?? null,
        mode,
        eligible: fulfillmentEligibleStatuses(mode),
      })
      return { groupIds: [] }
    }

    const baseSessionId = resolveBaseStripeSessionId(seed.stripeSessionId)
    const orders = await loadSessionOrdersForFulfillment(baseSessionId, mode)
    if (orders.length === 0) {
      logFulfillment("skip_no_session_lines", { orderId, baseSessionId, mode })
      return { groupIds: [] }
    }

    const bySupplier = new Map<string, OrderWithProduct[]>()
    for (const order of orders) {
      const list = bySupplier.get(order.supplierId) ?? []
      list.push(order)
      bySupplier.set(order.supplierId, list)
    }

    const groupIds: string[] = []

    for (const [supplierId, supplierOrders] of bySupplier) {
      const integration = await resolveIntegrationForProduct(
        supplierOrders[0]!.product,
        supplierId
      )

      const group = await fulfillmentPrisma.fulfillmentGroup.upsert({
        where: {
          stripeSessionId_supplierId: {
            stripeSessionId: baseSessionId,
            supplierId,
          },
        },
        create: {
          stripeSessionId: baseSessionId,
          supplierId,
          supplierIntegrationId: integration?.id ?? null,
          status: FulfillmentGroupStatus.PENDING,
        },
        update: {
          supplierIntegrationId: integration?.id ?? undefined,
        },
      })
      groupIds.push(group.id)

      for (const order of supplierOrders) {
        await fulfillmentPrisma.fulfillmentItem.upsert({
          where: { orderId: order.id },
          create: {
            fulfillmentGroupId: group.id,
            orderId: order.id,
            quantity: order.quantity,
          },
          update: {
            quantity: order.quantity,
            fulfillmentGroupId: group.id,
          },
        })
      }

      logFulfillment("group_ready", {
        groupId: group.id,
        stripeSessionId: baseSessionId,
        supplierId,
        lineCount: supplierOrders.length,
        integrationId: integration?.id ?? null,
      })

      if (
        !options?.skipAutoBuy &&
        (group.status === FulfillmentGroupStatus.PENDING ||
          group.status === FulfillmentGroupStatus.FAILED)
      ) {
        // Kept alive after the response (a floating promise is frozen with the function and resumes minutes later —
        // that is how a 10s database transaction ended up "expired after 93s"). Errors are contained and logged.
        void runAfterResponse("fulfillment_auto_buy", () => this.autoBuy(group.id))
      }
    }

    return { groupIds }
  }

  async onCheckoutPaid(stripeSessionId: string): Promise<{ groupIds: string[] }> {
    const base = resolveBaseStripeSessionId(stripeSessionId)
    const first = await prisma.order.findFirst({
      where: stripeSessionOrderWhere(base),
      select: { id: true },
      orderBy: { createdAt: "asc" },
    })
    if (!first) return { groupIds: [] }
    return this.onOrderCreated(first.id)
  }

  async autoBuy(groupId: string): Promise<{ ok: boolean; error?: string }> {
    const group = await fulfillmentPrisma.fulfillmentGroup.findUnique({
      where: { id: groupId },
      include: {
        supplierIntegration: true,
        items: {
          include: {
            order: {
              include: {
                product: {
                  select: {
                    id: true,
                    name: true,
                    externalId: true,
                    sourceSkuId: true,
                    sourceIntegrationId: true,
                    externalProvider: true,
                    importSource: true,
                  },
                },
              },
            },
          },
        },
      },
    })

    if (!group) return { ok: false, error: "group_not_found" }
    if (
      group.status === FulfillmentGroupStatus.SHIPPED ||
      group.status === FulfillmentGroupStatus.DELIVERED ||
      group.status === FulfillmentGroupStatus.AUTO_BUYING
    ) {
      return { ok: true }
    }

    // State machine step 2: never buy from a supplier for an order the money side closed (refunded / cancelled), that
    // was never paid, or whose payment is disputed — re-read NOW (the group may be days old: retry, backfill). This
    // also covers the manual path below (it puts the group in the supplier's to-ship queue). The check cannot lock the
    // external call: an order closed during the purchase itself is caught after it (see "auto_buy_success").
    const fresh = await fulfillmentPrisma.order.findMany({
      where: { id: { in: group.items.map((i) => i.orderId) } },
      select: { id: true, status: true, paymentSettlementStatus: true },
    })
    const blocking = ordersBlockingSupplierPurchase(fresh)
    if (blocking.length > 0) {
      const error = `BLOCKED_ORDER_STATE:${blocking.map((b) => `${b.id}:${b.reason}`).join(",")}`.slice(0, 500)
      await this.markFailed(groupId, error)
      void opsWebhookAlert(`[fulfillment] auto-buy refused for group ${groupId}: ${error} — nothing was ordered from the supplier`)
      return { ok: false, error: "BLOCKED_ORDER_STATE" }
    }

    await withFulfillmentWriteRetry("auto_buy_mark_buying", () =>
      fulfillmentPrisma.$transaction(
        async (tx) =>
          tx.fulfillmentGroup.update({
            where: { id: groupId },
            data: { status: FulfillmentGroupStatus.AUTO_BUYING, error: null },
          }),
        { timeout: FULFILLMENT_TX_TIMEOUT_MS }
      )
    )

    const orders = group.items.map((i) => i.order)
    if (orders.length === 0) {
      await this.markFailed(groupId, "NO_ORDER_LINES")
      return { ok: false, error: "NO_ORDER_LINES" }
    }

    const shippingAddress = parseShipping(orders[0]!.shippingAddress)
    const customerEmail = orders[0]!.customerEmail
    const integration =
      group.supplierIntegration ??
      (await resolveIntegrationForProduct(orders[0]!.product, group.supplierId))

    if (!integration) {
      const leadProduct = orders[0]!.product
      console.log("[fulfillment] no integration", {
        productId: leadProduct.id,
        hasSourceIntegrationId: Boolean(leadProduct.sourceIntegrationId),
        supplierId: group.supplierId,
      })

      await withFulfillmentWriteRetry("auto_buy_manual_required", () =>
        fulfillmentPrisma.fulfillmentGroup.update({
          where: { id: groupId },
          data: {
            status: FulfillmentGroupStatus.AWAITING_SHIPMENT,
            manualNote: "Manual fulfillment required — no connected integration",
            supplierIntegrationId: null,
          },
        })
      )

      for (const order of orders) {
        void dispatchMerchantOrderAlerts(order.id)
      }

      await recalcOrderFulfillmentStatus(orders.map((o) => o.id))
      logFulfillment("manual_required", { groupId, supplierId: group.supplierId })
      return { ok: true }
    }

    const provider = integration.provider
    let result:
      | { ok: true; externalOrderId: string; raw: unknown; payload: unknown }
      | { ok: false; error: string; raw?: unknown; payload: unknown }

    if (provider === IntegrationProvider.SHOPIFY) {
      const payload = {
        customerEmail,
        shippingAddress,
        lines: buildShopifyLines(orders),
      }
      const shopify = await createShopifyFulfillmentOrder({
        integration,
        ...payload,
      })
      result = shopify.ok
        ? { ok: true, externalOrderId: shopify.externalOrderId, raw: shopify.raw, payload }
        : { ok: false, error: shopify.error, raw: shopify.raw, payload }
    } else if (provider === IntegrationProvider.WOOCOMMERCE) {
      const payload = {
        customerEmail,
        shippingAddress,
        lines: buildWooLines(orders),
      }
      const woo = await createWooFulfillmentOrder({
        integration: {
          provider: integration.provider,
          shopDomain: integration.shopDomain,
          accessTokenEncrypted: integration.accessTokenEncrypted,
        },
        ...payload,
      })
      result = woo.ok
        ? { ok: true, externalOrderId: woo.externalOrderId, raw: woo.raw, payload }
        : { ok: false, error: woo.error, raw: woo.raw, payload }
    } else {
      await withFulfillmentWriteRetry("auto_buy_unsupported_provider", () =>
        fulfillmentPrisma.fulfillmentGroup.update({
          where: { id: groupId },
          data: {
            status: FulfillmentGroupStatus.AWAITING_SHIPMENT,
            manualNote: `Manual fulfillment — unsupported provider ${provider ?? "unknown"}`,
          },
        })
      )
      for (const order of orders) {
        void dispatchMerchantOrderAlerts(order.id)
      }
      return { ok: true }
    }

    if (!result.ok) {
      await this.markFailed(groupId, result.error, {
        autoBuyPayload: result.payload,
        autoBuyResponse: result.raw ?? null,
      })
      return { ok: false, error: result.error }
    }

    const purchase = await withFulfillmentWriteRetry("auto_buy_success", () =>
      fulfillmentPrisma.$transaction(
        async (tx) => {
          await tx.fulfillmentGroup.update({
            where: { id: groupId },
            data: {
              status: FulfillmentGroupStatus.AWAITING_SHIPMENT,
              externalOrderId: result.externalOrderId,
              autoBuyPayload: result.payload as Prisma.InputJsonValue,
              autoBuyResponse: result.raw as Prisma.InputJsonValue,
              error: null,
              supplierIntegrationId: integration.id,
            },
          })
          const ids = orders.map((o) => o.id)
          // The supplier's order id is a fact (needed to cancel / recall): always recorded.
          await tx.order.updateMany({ where: { id: { in: ids } }, data: { supplierOrderId: result.externalOrderId } })
          // Shipping facts only on open orders; "preparing" only where the machine accepts it (paid / preparing,
          // not closed, not unpaid, not disputed) — a refund that landed during the purchase wins.
          const open = await tx.order.updateMany({
            where: whereOrderAccepts("shipment_facts", ids),
            data: { supplierPreparingAt: new Date(), fulfillmentStatus: "ORDERED" },
          })
          await tx.order.updateMany({ where: whereOrderAccepts("preparing_status", ids), data: { status: "preparing" } })
          return { closedDuringPurchase: ids.length - open.count }
        },
        { timeout: FULFILLMENT_TX_TIMEOUT_MS }
      )
    )

    if (purchase.closedDuringPurchase > 0) {
      void opsWebhookAlert(
        `[fulfillment] group ${groupId}: supplier order ${result.externalOrderId} placed but ${purchase.closedDuringPurchase} line(s) were refunded / cancelled during the purchase — cancel it at the supplier`,
      )
    }
    await recalcOrderFulfillmentStatus(orders.map((o) => o.id))
    logFulfillment("auto_buy_success", {
      groupId,
      externalOrderId: result.externalOrderId,
      provider,
    })
    return { ok: true }
  }

  async retryAutoBuy(groupId: string): Promise<{ ok: boolean; error?: string }> {
    const group = await fulfillmentPrisma.fulfillmentGroup.findUnique({
      where: { id: groupId },
      select: { status: true },
    })
    if (!group) return { ok: false, error: "group_not_found" }
    if (group.status !== FulfillmentGroupStatus.FAILED) {
      return { ok: false, error: "not_failed" }
    }

    await withFulfillmentWriteRetry("auto_buy_retry_reset", () =>
      fulfillmentPrisma.fulfillmentGroup.update({
        where: { id: groupId },
        data: { status: FulfillmentGroupStatus.PENDING, error: null },
      })
    )
    return this.autoBuy(groupId)
  }

  private async markFailed(
    groupId: string,
    error: string,
    extra?: { autoBuyPayload?: unknown; autoBuyResponse?: unknown }
  ) {
    await withFulfillmentWriteRetry("auto_buy_failed", () =>
      fulfillmentPrisma.fulfillmentGroup.update({
        where: { id: groupId },
        data: {
          status: FulfillmentGroupStatus.FAILED,
          error: error.slice(0, 2000),
          autoBuyPayload: extra?.autoBuyPayload as Prisma.InputJsonValue | undefined,
          autoBuyResponse: extra?.autoBuyResponse as Prisma.InputJsonValue | undefined,
        },
      })
    )
    logFulfillment("auto_buy_failed", { groupId, error })
  }

  async onTrackingUpdate(
    groupId: string,
    trackingNumber: string,
    carrier: string,
    options?: { trackingUrl?: string | null; source?: "supplier_mark_shipped" | "supplier_fulfillment_webhook" }
  ): Promise<{ ok: boolean; error?: string }> {
    const normalized = trackingNumber.trim()
    const carrierLabel = carrier.trim()
    if (!normalized || !carrierLabel) {
      return { ok: false, error: "missing_tracking" }
    }

    const group = await fulfillmentPrisma.fulfillmentGroup.findUnique({
      where: { id: groupId },
      include: { items: { select: { orderId: true } } },
    })
    if (!group) return { ok: false, error: "group_not_found" }

    const trackingUrl =
      options?.trackingUrl?.trim() ||
      carrierTrackingUrl(carrierLabel, normalized) ||
      null

    const orderIds = group.items.map((i) => i.orderId)

    // State machine step 2: the group records the parcel (a fact); each order goes through the guarded shipment writer
    // (closed / unpaid orders keep their status, a dispute keeps "disputed", a refund landing meanwhile wins) and the
    // first shipment is claimed in the database — a repeated tracking update no longer re-sends the e-mail or rewrites
    // shippedAt.
    const outcomes = await withFulfillmentWriteRetry("tracking_update", () =>
      fulfillmentPrisma.$transaction(
        async (tx) => {
          await tx.fulfillmentGroup.update({
            where: { id: groupId },
            data: {
              status: FulfillmentGroupStatus.SHIPPED,
              trackingNumber: normalized,
              trackingCarrier: carrierLabel,
              trackingUrl,
            },
          })

          const snapshots = await tx.order.findMany({
            where: { id: { in: orderIds } },
            select: { id: true, ...SHIPMENT_SNAPSHOT_SELECT },
          })
          const result: Array<{ orderId: string; outcome: ShipmentWriteOutcome }> = []
          for (const snapshot of snapshots) {
            const outcome = await writeOrderShipment(tx, {
              orderId: snapshot.id,
              snapshot,
              isShipEvent: true,
              facts: { trackingNumber: normalized, trackingCarrier: carrierLabel, fulfillmentStatus: "SHIPPED" },
              tracking: { trackingNumber: normalized, trackingCarrier: carrierLabel },
            })
            result.push({ orderId: snapshot.id, outcome })
            if (outcome.kind === "refused") continue
            if (outcome.first || snapshot.trackingNumber !== normalized) {
              await recordOrderTrackingEvent(
                {
                  orderId: snapshot.id,
                  eventType: outcome.first ? "TRACKING_REGISTERED" : "TRACKING_UPDATED",
                  source: options?.source ?? "supplier_fulfillment_webhook",
                  trackingCarrier: carrierLabel,
                  trackingNumber: normalized,
                  fulfillmentStatus: "SHIPPED",
                  ...(outcome.first ? {} : { payload: { previousTrackingNumber: snapshot.trackingNumber, groupId } }),
                },
                tx
              )
            }
          }
          return result
        },
        { timeout: FULFILLMENT_TX_TIMEOUT_MS }
      )
    )

    await recalcOrderFulfillmentStatus(orderIds)

    const sessionGroups = await prisma.fulfillmentGroup.findMany({
      where: { stripeSessionId: group.stripeSessionId },
      select: { status: true },
    })
    const shippedCount = sessionGroups.filter(
      (g) => g.status === "SHIPPED" || g.status === "DELIVERED"
    ).length
    const totalCount = sessionGroups.length

    for (const { orderId, outcome } of outcomes) {
      if (outcome.kind === "refused") {
        console.warn("[fulfillment-orchestrator]", { metric: "shipment_refused", groupId, orderId, reason: outcome.reason })
        void opsWebhookAlert(
          `[fulfillment] tracking ${normalized} for order ${orderId} (${outcome.reason}): goods may have left — recall or recover`,
        )
        continue
      }
      if (!outcome.first) continue
      void notifyMarketplaceOrderShipped(orderId, {
        trackingNumber: normalized,
        carrier: carrierLabel,
        trackingUrl,
      })
    }

    logFulfillment("tracking_updated", {
      groupId,
      trackingNumber: normalized,
      carrier: carrierLabel,
      part: `${shippedCount}/${totalCount}`,
    })
    return { ok: true }
  }

  async getUnifiedTracking(orderId: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        stripeSessionId: true,
        customerEmail: true,
        buyerUserId: true,
        supplier: { select: { store: { select: { partnerListingCode: true } } } },
      },
    })
    if (!order) return null

    const baseSessionId = resolveBaseStripeSessionId(order.stripeSessionId)
    const groups = await prisma.fulfillmentGroup.findMany({
      where: { stripeSessionId: baseSessionId },
      include: {
        items: {
          include: {
            order: {
              select: {
                id: true,
                product: { select: { name: true } },
                quantity: true,
              },
            },
          },
        },
        supplierIntegration: { select: { provider: true, shopDomain: true } },
      },
      orderBy: { createdAt: "asc" },
    })

    return {
      orderId: order.id,
      stripeSessionId: baseSessionId,
      parcelCount: groups.length,
      groups: groups.map((g, index) => ({
        id: g.id,
        index: index + 1,
        status: g.status,
        supplierId: g.supplierId,
        provider: g.supplierIntegration?.provider ?? null,
        externalOrderId: g.externalOrderId,
        trackingNumber: g.trackingNumber,
        trackingCarrier: g.trackingCarrier,
        trackingUrl: g.trackingUrl,
        manualNote: g.manualNote,
        error: g.error,
        items: g.items.map((item) => ({
          orderId: item.orderId,
          quantity: item.quantity,
          productName: item.order.product.name,
        })),
      })),
    }
  }
}

export const fulfillmentOrchestrator = new FulfillmentOrchestrator()

/** Background hook after checkout — non-blocking. */
export async function triggerFulfillmentOrchestratorForSession(
  stripeSessionId: string
): Promise<void> {
  try {
    const { groupIds } = await fulfillmentOrchestrator.onCheckoutPaid(stripeSessionId)
    logFulfillment("checkout_triggered", { stripeSessionId, groupCount: groupIds.length })
  } catch (e) {
    console.error("[fulfillment-orchestrator] checkout_trigger_failed", {
      stripeSessionId,
      error: e instanceof Error ? e.message : String(e),
    })
  }
}

export { MAX_AUTO_BUY_ATTEMPTS }
