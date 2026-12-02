import { notifyMarketplaceOrderShipped } from "@/lib/emails/notify-order-shipped"
import { syncAffisellShipmentToMedusaIfNeeded } from "@/lib/medusa/sync-order-fulfillment"
import { logAutoDsFulfillmentEvent, type AutoDsLogSource } from "@/lib/autods/fulfillment-log"
import { recordOrderTrackingEvent } from "@/lib/order-tracking-event"
import { registerPartnerTrackingForCarrierDelivery } from "@/lib/order-carrier-delivery"
import { trackingLockWriteFields } from "@/lib/order-tracking-lock.shared"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import { SHIPMENT_SNAPSHOT_SELECT, writeOrderShipment } from "@/lib/orders/guarded-shipment-write.server"
import { runAfterResponse } from "@/lib/after-response"
import { autodsProgressGuard, autodsProgressRank, currentProgressRank } from "@/lib/autods/progress-guard"
import { attachOrphanAutoDsEvent } from "@/lib/autods/attach-orphan-event.server"
import { prisma } from "@/lib/prisma"

export type AutoDsTrackingPayload = {
  autodsOrderId: string
  status: string
  trackingNumber?: string | null
  trackingUrl?: string | null
  carrier?: string | null
  /** Our order id echoed by AutoDS — used ONLY to attach an orphan event when the caller verified the signature. */
  sellSiteOrderId?: string | null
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


export async function applyAutoDsTrackingUpdate(args: {
  payload: AutoDsTrackingPayload
  source: AutoDsLogSource
  response?: unknown
  event: string
  /** True only for a webhook whose AutoDS signature was VERIFIED: allows attaching an orphan event by our order id. */
  allowAttachBySellSiteOrderId?: boolean
}): Promise<ApplyAutoDsTrackingResult> {
  const autodsOrderId = args.payload.autodsOrderId.trim()
  if (!autodsOrderId) {
    return { ok: false, skipped: "missing_autods_order_id" }
  }

  const findOrder = () => prisma.order.findUnique({
    where: { autodsOrderId },
    select: {
      id: true,
      autodsStatus: true,
      autodsTracking: true,
      autodsTrackingUrl: true,
      autodsCarrier: true,
      autodsShippedEmailSentAt: true,
      ...SHIPMENT_SNAPSHOT_SELECT,
      trackingLockedAt: true,
      fulfillmentStatus: true,
      medusaOrderId: true,
    },
  })

  let order = await findOrder()
  // Orphan event (purchase `uncertain`: we never got the AutoDS id): attach it by OUR id, signed webhooks only.
  const sellSite = args.payload.sellSiteOrderId?.trim()
  if (!order && sellSite && args.allowAttachBySellSiteOrderId) {
    const attach = await attachOrphanAutoDsEvent({ orderId: sellSite, autodsOrderId })
    if (attach.attached) order = await findOrder()
    if ("blockedWithoutReservation" in attach && attach.blockedWithoutReservation) {
      // C7: AutoDS held an order with NO blocking reservation on our side (bought through a path without a claim, or a
      // purchase resolved "absent" by hand). The key is now blocked (no second purchase); a person must check it.
      await runAfterResponse("autods_order_without_reservation_alert", () =>
        opsWebhookAlert(
          `[autods] AutoDS order ${autodsOrderId} exists for our order ${sellSite} WITHOUT a reservation on our side. New purchases of it are now blocked. Check how it was bought and whether a duplicate exists.`,
        ),
      )
    } else if (!attach.attached && attach.reason !== "invalid") {
      // R3: a SIGNED AutoDS event carrying our id PROVES AutoDS holds an order for it, yet it cannot be attached — e.g.
      // the purchase was resolved "rejected" by hand (then re-buyable: a second purchase is possible), or the order
      // already has another AutoDS id (two AutoDS orders). Never silent.
      console.error("[autods]", { orderId: sellSite, autodsOrderId, result: "orphan_event_unattachable", ...attach })
      await runAfterResponse("autods_orphan_unattachable_alert", () =>
        opsWebhookAlert(
          `[autods] AutoDS order ${autodsOrderId} exists for our order ${sellSite} but cannot be attached (${attach.reason}, claim ${attach.claimStatus ?? "?"}). Check before any new purchase; cancel the duplicate at AutoDS if there is one.`,
        ),
      )
    }
  }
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

  // Late / out-of-order event: never move an order BACKWARDS (same stage, e.g. a tracking correction, still applies).
  // Decided on the snapshot: AutoDS sends one order's events in sequence, so a stale event is a late retry seen after
  // the newer one committed. Residual window (documented): two events of different stages for the SAME order
  // processed in the same few milliseconds.
  if (autodsProgressRank(nextStatus) < currentProgressRank(order)) {
    await logAutoDsFulfillmentEvent({
      orderId: order.id,
      event: `${args.event}:stale`,
      response: { skipped: "stale_status", current: order.autodsStatus, incoming: nextStatus },
      source: args.source,
    })
    console.log("[autods]", { orderId: order.id, autodsOrderId, result: "stale_status", current: order.autodsStatus, incoming: nextStatus })
    return { ok: true, orderId: order.id, skipped: "stale_status", updated: false, emailSent: false }
  }

  const isShipEvent = nextStatus === "SHIPPED" || nextStatus === "DELIVERED"
  const wantsShippedEmail = nextStatus === "SHIPPED" && Boolean(nextTracking) && !order.autodsShippedEmailSentAt

  // State machine step 2: AutoDS facts (autods* columns) are always kept; the order's status, dates and fulfilment
  // status go through the guarded writer — a refunded / cancelled / unpaid order is never moved to "shipped", a
  // dispute keeps "disputed", a refund landing meanwhile wins, and only ONE delivery claims the first shipment
  // (AutoDS retries the same webhook: the e-mail flag is now written by the statement that wins that claim).
  const outcome = await writeOrderShipment(prisma, {
    orderId: order.id,
    snapshot: order,
    isShipEvent,
    alwaysData: {
      autodsStatus: nextStatus,
      ...(nextTracking ? { autodsTracking: nextTracking } : {}),
      ...(nextTrackingUrl ? { autodsTrackingUrl: nextTrackingUrl } : {}),
      ...(nextCarrier ? { autodsCarrier: nextCarrier } : {}),
    },
    facts: {
      ...(isShipEvent
        ? { fulfillmentStatus: nextStatus === "DELIVERED" ? ("DELIVERED" as const) : ("SHIPPED" as const) }
        : nextStatus === "FAILED"
          ? { fulfillmentStatus: "MANUAL_REQUIRED" as const }
          : {}),
      ...(nextTracking
        ? { trackingNumber: order.trackingNumber ?? nextTracking, ...(nextCarrier ? { trackingCarrier: nextCarrier } : {}) }
        : {}),
      ...(nextTracking && !order.trackingLockedAt ? trackingLockWriteFields("partner") : {}),
    },
    firstShipmentData: wantsShippedEmail ? { autodsShippedEmailSentAt: new Date() } : undefined,
    tracking: { trackingNumber: nextTracking, trackingCarrier: nextCarrier },
    // Atomic form of the "never backwards" rule above (the snapshot check stays: it avoids useless writes).
    progressGuard: autodsProgressGuard(nextStatus),
  })

  if (outcome.kind === "stale") {
    // Open order, but already further along when OUR statement ran (another event committed in between): nothing
    // written but AutoDS's own fields — not an anomaly, so no ops alert (unlike `refused` / `closed_meanwhile`).
    await logAutoDsFulfillmentEvent({
      orderId: order.id,
      event: `${args.event}:stale`,
      response: { skipped: "stale_status", decidedBy: "statement", incoming: nextStatus },
      source: args.source,
    })
    console.log("[autods]", { orderId: order.id, autodsOrderId, result: "stale_status", decidedBy: "statement", incoming: nextStatus })
    return { ok: true, orderId: order.id, skipped: "stale_status", updated: false, emailSent: false }
  }

  if (outcome.kind === "refused") {
    console.warn("[autods]", { orderId: order.id, autodsOrderId, autodsStatus: nextStatus, result: "shipment_refused", reason: outcome.reason })
    if (isShipEvent) {
      // after(): kept alive by the platform once the response is sent (a floating promise can be cut off).
      await runAfterResponse("autods:ops-alert-shipment-refused", () =>
        opsWebhookAlert(
          `[autods] ${nextStatus} for order ${order.id} (${outcome.reason}): goods may have left — recall or recover`,
        ),
      )
    }
    await logAutoDsFulfillmentEvent({
      orderId: order.id,
      event: `${args.event}:refused`,
      response: { reason: outcome.reason, payload: args.response ?? args.payload },
      source: args.source,
    })
    return { ok: true, orderId: order.id, skipped: outcome.reason, updated: false, emailSent: false }
  }

  const shippedNow = wantsShippedEmail && outcome.first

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
    // after(): the claim (autodsShippedEmailSentAt) is committed; a floating promise cut off by the platform would lose
    // the e-mail for good. at-least-once delivery needs the outbox (claude/architecture-webhook-inbox-outbox.md).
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
