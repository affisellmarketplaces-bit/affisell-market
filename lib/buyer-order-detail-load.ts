import "server-only"

import { listingDisplayTitle } from "@/lib/affiliate-listing-display"
import { buyerOrdersOwnerFilter } from "@/lib/account-orders-payload"
import { buyerVisibleMarketplaceOrderWhere } from "@/lib/buyer-order-visibility"
import { carrierTrackingUrl, estimateBuyerDeliveryAt } from "@/lib/buyer-carrier-tracking"
import { formatBuyerSafeReturnAddress } from "@/lib/buyer-return-address"
import {
  euWithdrawalEndsAt,
  isWithinEuWithdrawalWindow,
  withdrawalAnchorAt,
} from "@/lib/buyer-withdrawal-window"
import {
  getActiveReturn,
  hasBlockingReturnHistory,
  normalizeOrderEmail,
} from "@/lib/order-return-policy"
import { isTerminalReturnStatus } from "@/lib/order-return-types"
import { loadOrderTrackingTimeline, type OrderTrackingTimelineItem } from "@/lib/order-tracking-event"
import { orderChargedTotalCents } from "@/lib/money/split-guard"
import { fulfillmentOrchestrator } from "@/lib/fulfillment/orchestrator"
import type { UnifiedTrackingParcel } from "@/lib/fulfillment/unified-tracking-types"
import { prisma } from "@/lib/prisma"
import { loadOrderReturnWindowDaysFor } from "@/lib/return-terms.server"

import { orderAttentionFromFacts } from "@/lib/commerce/order-attention"
import type { OrderAttention } from "@/lib/commerce/buyer-order-situation"

export type BuyerOrderDetailDto = {
  id: string
  status: string
  createdAt: string
  quantity: number
  totalPaidCents: number
  product: { name: string; imageUrl: string | null }
  statusLabelKey: string
  trackingCarrier: string | null
  trackingNumber: string | null
  trackingUrl: string | null
  estimatedDeliveryAt: string | null
  deliveredAt: string | null
  withdrawalEndsAt: string | null
  returnEligible: boolean
  returnAddress: string | null
  partnerLabel: string
  activeReturn: {
    id: string
    status: string
    reasonCode: string
    createdAt: string
    buyerTrackingCarrier: string | null
    buyerTrackingNumber: string | null
  } | null
  lastReturn: { id: string; status: string; createdAt: string; terminal: boolean } | null
  trackingTimeline: OrderTrackingTimelineItem[]
  fulfillmentParcels: UnifiedTrackingParcel[]
  fulfillmentParcelCount: number
  /**
   * Buyer-safe projection of an internal state that needs the shopper's patience (proposed contract for A/B —
   * docs/design/COMMERCE-CONTINUITY-2026-12.md §4). Filled by `orderAttentionFromFacts` (DIV-4: a line waiting for a
   * person — MANUAL_REQUIRED, uncertain supplier answer — is never invisible).
   */
  attention?: OrderAttention
}

export async function loadBuyerOrderDetail(
  orderId: string,
  customerEmail: string,
  buyerUserId?: string | null
): Promise<BuyerOrderDetailDto | null> {
  const normalized = normalizeOrderEmail(customerEmail)
  const order = await prisma.order.findFirst({
    where: {
      id: orderId,
      // Same ownership rule as the list: the account that placed the order OR the checkout e-mail.
      ...buyerOrdersOwnerFilter(normalized, buyerUserId),
      ...buyerVisibleMarketplaceOrderWhere,
    },
    include: {
      product: { select: { name: true, images: true } },
      affiliateProduct: { select: { customTitle: true } },
      returns: { orderBy: { createdAt: "desc" } },
      supplier: {
        select: {
          store: { select: { returnAddress: true, shipFromAddress: true } },
        },
      },
    },
  })

  if (!order) return null

  const active = getActiveReturn(order.returns)
  const latest = order.returns[0] ?? null
  const returnAddrRaw =
    order.supplier.store?.returnAddress ?? order.supplier.store?.shipFromAddress ?? null
  const returnAddress = formatBuyerSafeReturnAddress(returnAddrRaw)
  const estimated = estimateBuyerDeliveryAt(order)
  const returnDays = await loadOrderReturnWindowDaysFor(order.id)
  const withdrawalEnd = euWithdrawalEndsAt(order, returnDays)

  const returnEligible =
    withdrawalAnchorAt(order) !== null &&
    isWithinEuWithdrawalWindow(order, new Date(), returnDays) &&
    (order.status === "paid" ||
      order.status === "preparing" ||
      order.status === "shipped") &&
    !active &&
    !hasBlockingReturnHistory(order.returns)

  const trackingTimeline = await loadOrderTrackingTimeline(order.id)
  const unified = await fulfillmentOrchestrator.getUnifiedTracking(order.id)
  const fulfillmentParcels: UnifiedTrackingParcel[] = unified?.groups ?? []
  const fulfillmentParcelCount = unified?.parcelCount ?? 0

  return {
    id: order.id,
    status: order.status,
    createdAt: order.createdAt.toISOString(),
    quantity: order.quantity,
    totalPaidCents: orderChargedTotalCents(order),
    product: {
      // The clean title the buyer saw on the listing, not the raw catalogue name.
      name: listingDisplayTitle(order.affiliateProduct?.customTitle, order.product.name),
      imageUrl: order.product.images[0] ?? null,
    },
    statusLabelKey: order.status,
    trackingCarrier: order.trackingCarrier,
    trackingNumber: order.trackingNumber,
    trackingUrl: carrierTrackingUrl(order.trackingCarrier, order.trackingNumber),
    estimatedDeliveryAt: estimated?.toISOString() ?? null,
    deliveredAt: (order.deliveredAt ?? order.deliveryConfirmedAt)?.toISOString() ?? null,
    withdrawalEndsAt: withdrawalEnd?.toISOString() ?? null,
    returnEligible,
    returnAddress,
    partnerLabel: "verifiedPartner",
    activeReturn: active
      ? {
          id: active.id,
          status: active.status,
          reasonCode: active.reasonCode,
          createdAt: active.createdAt.toISOString(),
          buyerTrackingCarrier: active.buyerTrackingCarrier,
          buyerTrackingNumber: active.buyerTrackingNumber,
        }
      : null,
    lastReturn: latest
      ? {
          id: latest.id,
          status: latest.status,
          createdAt: latest.createdAt.toISOString(),
          terminal: isTerminalReturnStatus(latest.status),
        }
      : null,
    trackingTimeline,
    fulfillmentParcels,
    fulfillmentParcelCount,
    attention: orderAttentionFromFacts({
      status: order.status,
      trackingNumber: order.trackingNumber,
      deliveredAt: order.deliveredAt ?? order.deliveryConfirmedAt,
      fulfillmentStatus: order.fulfillmentStatus,
      autodsStatus: order.autodsStatus,
    }),
  }
}
