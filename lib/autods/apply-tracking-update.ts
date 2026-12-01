import { notifyMarketplaceOrderShipped } from "@/lib/emails/notify-order-shipped"
import { syncAffisellShipmentToMedusaIfNeeded } from "@/lib/medusa/sync-order-fulfillment"
import { logAutoDsFulfillmentEvent, type AutoDsLogSource } from "@/lib/autods/fulfillment-log"
import { recordOrderTrackingEvent } from "@/lib/order-tracking-event"
import { registerPartnerTrackingForCarrierDelivery } from "@/lib/order-carrier-delivery"
import { trackingLockWriteFields } from "@/lib/order-tracking-lock.shared"
import { runAfterResponse } from "@/lib/after-response"
import { prisma } from "@/lib/prisma"

export type AutoDsTrackingPayload = {
  autodsOrderId: string
  status: string
  trackingNumber?: string | null
  trackingUrl?: string | null
  carrier?: string | null
}

export type ApplyAutoDsTrackingResult = {
  ok: boolean
  orderId?: string
  skipped?: string
  updated?: boolean
  emailSent?: boolean
}

function normalizeStatus(status: string): string {
  return status.trim().toUpperCase() || "PROCESSING"
}

/**
 * How far an order has gone: DELIVERED > SHIPPED > anything before shipment (PROCESSING, ORDERED, FAILED…).
 * AutoDS — like any webhook sender — does not guarantee delivery order, and retries: a late "SHIPPED" after
 * "DELIVERED" used to put the order back to SHIPPED, a late "FAILED" after "SHIPPED" to MANUAL_REQUIRED.
 */
export function autodsProgressRank(status: string | null | undefined): number {
  const s = (status ?? "").trim().toUpperCase()
  if (!s) return 0
  if (s === "DELIVERED") return 3
  if (s === "SHIPPED") return 2
  return 1
}

function currentProgressRank(order: { autodsStatus: string | null; fulfillmentStatus: string | null }): number {
  const f = (order.fulfillmentStatus ?? "").toUpperCase()
  return Math.max(autodsProgressRank(order.autodsStatus), f === "DELIVERED" ? 3 : f === "SHIPPED" ? 2 : 0)
}

export async function applyAutoDsTrackingUpdate(args: {
  payload: AutoDsTrackingPayload
  source: AutoDsLogSource
  response?: unknown
  event: string
}): Promise<ApplyAutoDsTrackingResult> {
  const autodsOrderId = args.payload.autodsOrderId.trim()
  if (!autodsOrderId) {
    return { ok: false, skipped: "missing_autods_order_id" }
  }

  const order = await prisma.order.findUnique({
    where: { autodsOrderId },
    select: {
      id: true,
      autodsStatus: true,
      autodsTracking: true,
      autodsTrackingUrl: true,
      autodsCarrier: true,
      autodsShippedEmailSentAt: true,
      trackingNumber: true,
      shippedAt: true,
      trackingLockedAt: true,
      fulfillmentStatus: true,
      medusaOrderId: true,
    },
  })

  if (!order) {
    console.log("[autods]", {
      autodsOrderId,
      result: "order_not_found",
      source: args.source,
      event: args.event,
    })
    return { ok: true, skipped: "order_not_found" }
  }

  const nextStatus = normalizeStatus(args.payload.status)
  const nextTracking = args.payload.trackingNumber?.trim() || null
  const nextTrackingUrl = args.payload.trackingUrl?.trim() || null
  const nextCarrier = args.payload.carrier?.trim() || null

  const trackingAlreadyPresent = Boolean(order.autodsTracking)
  const trackingUnchanged =
    trackingAlreadyPresent &&
    Boolean(nextTracking) &&
    order.autodsTracking === nextTracking &&
    order.autodsStatus === nextStatus &&
    order.autodsTrackingUrl === nextTrackingUrl &&
    order.autodsCarrier === nextCarrier

  if (trackingUnchanged) {
    await logAutoDsFulfillmentEvent({
      orderId: order.id,
      event: `${args.event}:noop`,
      response: args.response ?? { skipped: "unchanged" },
      source: args.source,
    })
    return { ok: true, orderId: order.id, skipped: "unchanged", updated: false }
  }

  // Out of order / replay: never move an order BACKWARDS. Same rank (e.g. a tracking-number correction) still applies.
  if (autodsProgressRank(nextStatus) < currentProgressRank(order)) {
    await logAutoDsFulfillmentEvent({
      orderId: order.id,
      event: `${args.event}:stale`,
      response: args.response ?? { skipped: "stale_status", current: order.autodsStatus, incoming: nextStatus },
      source: args.source,
    })
    console.log("[autods]", {
      orderId: order.id,
      autodsOrderId,
      result: "stale_status",
      current: order.autodsStatus,
      incoming: nextStatus,
    })
    return { ok: true, orderId: order.id, skipped: "stale_status", updated: false }
  }

  const wantsShippedNotice = nextStatus === "SHIPPED" && Boolean(nextTracking)

  // The order write and the "shipped" notice CLAIM commit together or not at all. The claim is a conditional write
  // (autodsShippedEmailSentAt AND shippedAt still empty): two identical deliveries at the same time cannot both win
  // it, so the buyer gets ONE e-mail — before, both requests read "not sent yet" and both sent it. If the order write
  // fails, the claim rolls back with it and AutoDS's retry can still notify.
  const shippedNow = await prisma.$transaction(async (tx) => {
    const claimed = wantsShippedNotice
      ? (
          await tx.order.updateMany({
            where: { id: order.id, autodsShippedEmailSentAt: null, shippedAt: null },
            data: { autodsShippedEmailSentAt: new Date() },
          })
        ).count === 1
      : false

    await tx.order.update({
      where: { id: order.id },
      data: {
        autodsStatus: nextStatus,
        ...(nextTracking ? { autodsTracking: nextTracking } : {}),
        ...(nextTrackingUrl ? { autodsTrackingUrl: nextTrackingUrl } : {}),
        ...(nextCarrier ? { autodsCarrier: nextCarrier } : {}),
        ...(nextStatus === "SHIPPED" || nextStatus === "DELIVERED"
          ? {
              status: "shipped",
              shippedAt: order.shippedAt ?? new Date(),
              fulfillmentStatus:
                nextStatus === "DELIVERED"
                  ? "DELIVERED"
                  : nextStatus === "SHIPPED"
                    ? "SHIPPED"
                    : "ORDERED",
              fulfilledAt: new Date(),
            }
          : nextStatus === "FAILED"
            ? { fulfillmentStatus: "MANUAL_REQUIRED" }
            : {}),
        ...(nextTracking
          ? {
              trackingNumber: order.trackingNumber ?? nextTracking,
              trackingCarrier: nextCarrier ?? undefined,
            }
          : {}),
        ...(nextTracking && !order.trackingLockedAt ? trackingLockWriteFields("partner") : {}),
      },
    })
    return claimed
  })

  if (shippedNow && nextTracking) {
    await runAfterResponse("autods:register-carrier-tracking", () =>
      registerPartnerTrackingForCarrierDelivery({
        orderId: order.id,
        trackingNumber: nextTracking,
        carrier: nextCarrier,
      }),
    )
    await recordOrderTrackingEvent({
      orderId: order.id,
      eventType: "TRACKING_REGISTERED",
      source: "autods",
      trackingCarrier: nextCarrier,
      trackingNumber: nextTracking,
      fulfillmentStatus: "SHIPPED",
      verificationMethod: "partner",
      payload: { autodsOrderId, event: args.event, source: args.source },
    })
  } else if (
    nextTracking &&
    order.trackingNumber &&
    order.trackingNumber !== nextTracking
  ) {
    await recordOrderTrackingEvent({
      orderId: order.id,
      eventType: "TRACKING_UPDATED",
      source: "autods",
      trackingCarrier: nextCarrier,
      trackingNumber: nextTracking,
      fulfillmentStatus: nextStatus === "DELIVERED" ? "DELIVERED" : "SHIPPED",
      verificationMethod: "partner",
      payload: { previousTrackingNumber: order.trackingNumber, autodsOrderId },
    })
  }

  if (nextStatus === "DELIVERED" && order.fulfillmentStatus !== "DELIVERED") {
    console.log("[autods]", {
      orderId: order.id,
      autodsOrderId,
      result: "partner_delivered_status_only",
      note: "deliveredAt awaits carrier webhook",
    })
  }

  await logAutoDsFulfillmentEvent({
    orderId: order.id,
    event: args.event,
    response: args.response ?? args.payload,
    source: args.source,
  })

  console.log("[autods]", {
    orderId: order.id,
    autodsOrderId,
    autodsStatus: nextStatus,
    tracking: nextTracking,
    result: "updated",
    source: args.source,
  })

  if (shippedNow && nextTracking) {
    // after(): kept alive by the platform once the response is sent — a floating promise could be cut off, losing
    // the e-mail while the claim above says it was sent.
    await runAfterResponse("autods:notify-shipped", () =>
      notifyMarketplaceOrderShipped(order.id, {
        trackingNumber: nextTracking,
        trackingUrl: nextTrackingUrl,
        carrier: nextCarrier,
      }),
    )

    const medusaOrderId = order.medusaOrderId
    if (medusaOrderId) {
      await runAfterResponse("autods:medusa-shipment-sync", () =>
        syncAffisellShipmentToMedusaIfNeeded({
          affisellOrderId: order.id,
          medusaOrderId,
          trackingNumber: nextTracking,
          trackingCarrier: nextCarrier,
        }),
      )
    }
  }

  return {
    ok: true,
    orderId: order.id,
    updated: true,
    emailSent: shippedNow,
  }
}
