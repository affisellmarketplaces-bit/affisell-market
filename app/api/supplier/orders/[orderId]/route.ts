import { z } from "zod"

import { auth } from "@/auth"
import {
  isSupplierBlindDropshipOrder,
  mapMarketplaceOrder,
  supplierOrderInclude,
} from "@/lib/supplier-orders-payload"
import { toSupplierFulfillmentOrderPublic } from "@/lib/supplier-orders-public-api"
import { notifyMarketplaceOrderShipped } from "@/lib/emails/notify-order-shipped"
import { syncAffisellShipmentToMedusaIfNeeded } from "@/lib/medusa/sync-order-fulfillment"
import { triggerOrderTransferRelease } from "@/lib/trigger-order-transfer-release"
import { triggerLightningPayout } from "@/lib/stripe-lightning"
import { appClaimStore } from "@/lib/supplier-purchase/guard.server"
import { gateHumanFulfilment, humanGateRefusal } from "@/lib/supplier-purchase/human-purchase-gate"
import { prisma } from "@/lib/prisma"
import {
  extractShippingCountryIso2FromAddress,
  isTrustedCarrierLabelForCountry,
} from "@/lib/trusted-carriers-shared"
import { validateShipTrackingForShip } from "@/lib/ship-tracking-validate"
import { registerAfterShipTracking } from "@/lib/aftership-tracking"
import { recordOrderTrackingEvent } from "@/lib/order-tracking-event"
import {
  assertSupplierMayRegisterTracking,
  trackingLockWriteFields,
} from "@/lib/order-tracking-lock.shared"
import { writeOrderShipment } from "@/lib/orders/guarded-shipment-write.server"
import { PREPARABLE_STATUS_SPELLINGS, whereOrderAccepts } from "@/lib/orders/order-write-guard"
import { opsWebhookAlert } from "@/lib/ops-webhook"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const markPreparingSchema = z.object({ action: z.literal("mark_preparing") }).strict()

const markShippedSchema = z
  .object({
    action: z.literal("mark_shipped"),
    trackingCarrier: z.string().min(1).max(80),
    trackingNumber: z.string().min(1).max(120),
  })
  .strict()

const patchSchema = z.discriminatedUnion("action", [markPreparingSchema, markShippedSchema])

export async function PATCH(
  req: Request,
  ctx: { params: Promise<{ orderId: string }> }
) {
  const session = await auth()
  if (!session?.user?.id) {
    return Response.json({ error: "Not authenticated" }, { status: 401 })
  }
  if ((session.user as { role?: string }).role !== "SUPPLIER") {
    return Response.json({ error: "Forbidden" }, { status: 403 })
  }

  const { orderId } = await ctx.params
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: "Invalid JSON" }, { status: 400 })
  }
  const parsed = patchSchema.safeParse(body)
  if (!parsed.success) {
    return Response.json({ error: "Invalid body", details: parsed.error.flatten() }, { status: 400 })
  }

  if (await isSupplierBlindDropshipOrder(orderId, session.user.id)) {
    return Response.json(
      {
        error:
          "Blind dropship orders are sent to your partner API automatically. Use your partner webhook for tracking updates.",
      },
      { status: 400 }
    )
  }

  const existing = await prisma.order.findFirst({
    where: { id: orderId, supplierId: session.user.id },
    include: { product: { select: { name: true } } },
  })
  if (!existing) {
    return Response.json({ error: "Order not found" }, { status: 404 })
  }
  if (parsed.data.action === "mark_preparing") {
    if (existing.status !== "paid") {
      return Response.json(
        {
          error:
            existing.status === "preparing"
              ? "Order is already marked as preparing."
              : "Only paid orders can move to preparing.",
        },
        { status: 409 }
      )
    }

    // A person starting an order takes its purchase reservation first (MANUAL_PURCHASE_RESERVATION, default off).
    const gate = await gateHumanFulfilment({
      orderIds: [orderId],
      actorId: session.user.id,
      action: "start",
      route: "supplier.orders.mark_preparing",
      store: appClaimStore,
    })
    if (!gate.allowed) return humanGateRefusal(gate)

    // State machine step 4: ONE conditional statement. The read above is only for the error message; the write itself
    // requires the order to be still paid, still open and still the supplier's — a refund / cancellation / dispute that
    // lands while the supplier clicks wins, and nobody is told "being packed" for an order nobody pays for.
    const updated = await prisma.$transaction(async (tx) => {
      const claimed = await tx.order.updateMany({
        where: { AND: [whereOrderAccepts("preparing_status", orderId), { supplierId: session.user.id, status: "paid" }] },
        data: {
          status: "preparing",
          supplierPreparingAt: new Date(),
        },
      })
      if (claimed.count !== 1) return null
      const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: supplierOrderInclude })

      const productName = existing.product?.name ?? "Your order"

      if (order.buyerUserId) {
        await tx.notification.create({
          data: {
            userId: order.buyerUserId,
            type: "ORDER_PREPARING",
            message: `Good news · ${productName} — your seller confirmed the order is being packed. Tracking will drop as soon as the parcel ships. Bonne nouvelle · ${productName} — votre vendeur prépare votre commande.`,
            orderId: order.id,
          },
        })
      }

      await tx.notification.create({
        data: {
          userId: order.affiliateId,
          type: "ORDER_PREP_UPDATE",
          message: `Fulfillment · ${productName} — supplier started preparing the package; your buyer gets the same heads-up in “My orders”.`,
          orderId: order.id,
        },
      })

      return order
    })

    if (!updated) {
      console.warn("[supplier-order]", { orderId, action: "mark_preparing", result: "refused_order_changed" })
      return Response.json(
        { error: "This order changed (refunded, cancelled or disputed) and can no longer move to preparing.", code: "order_not_preparable" },
        { status: 409 }
      )
    }

    return Response.json({ order: toSupplierFulfillmentOrderPublic(mapMarketplaceOrder(updated)) })
  }

  if (!["paid", "preparing"].includes(existing.status)) {
    return Response.json({ error: "Order is not awaiting shipment" }, { status: 409 })
  }

  const shipGate = await gateHumanFulfilment({
    orderIds: [orderId],
    actorId: session.user.id,
    action: existing.status === "paid" ? "start" : "ship",
    route: "supplier.orders.mark_shipped",
    store: appClaimStore,
  })
  if (!shipGate.allowed) return humanGateRefusal(shipGate)

  const tracking = parsed.data.trackingNumber.trim()
  const lockGate = assertSupplierMayRegisterTracking(existing, tracking)
  if (!lockGate.ok) {
    return Response.json({ error: lockGate.message, code: lockGate.code }, { status: 409 })
  }

  const countryIso2 = extractShippingCountryIso2FromAddress(existing.shippingAddress)
  const carrier = parsed.data.trackingCarrier.trim()
  if (!isTrustedCarrierLabelForCountry(countryIso2, carrier)) {
    return Response.json(
      { error: "Invalid carrier for destination country", code: "invalid_carrier" },
      { status: 400 }
    )
  }

  const trackingCheck = await validateShipTrackingForShip({
    trackingCarrier: carrier,
    trackingNumber: tracking,
    orderId,
    customerEmail: existing.customerEmail,
    // Step 4: registration with the carrier happens only AFTER the guarded write shipped the order (below) — never
    // for an order refunded / cancelled while the supplier was validating.
    register: false,
  })
  if (!trackingCheck.ok) {
    return Response.json({ error: trackingCheck.message, code: trackingCheck.code, params: trackingCheck.params }, { status: 400 })
  }
  const normalizedTracking = trackingCheck.normalized

  // State machine step 4: the write goes through the guarded shipment writer. The checks above ran on a snapshot taken
  // BEFORE a network call (tracking validation); a refund / cancellation / dispute landing meanwhile is decided in the
  // statement itself: the order is not re-opened, no buyer notification, no payout trigger, ops are alerted.
  const shippedAt = new Date()
  const result = await prisma.$transaction(async (tx) => {
    const outcome = await writeOrderShipment(tx, {
      orderId,
      snapshot: {
        status: existing.status,
        paymentSettlementStatus: existing.paymentSettlementStatus,
        shippedAt: existing.shippedAt,
        trackingNumber: existing.trackingNumber,
      },
      isShipEvent: true,
      facts: {
        trackingCarrier: carrier,
        trackingNumber: normalizedTracking,
        fulfillmentStatus: "SHIPPED",
        ...trackingLockWriteFields(trackingCheck.verifiedBy),
      },
      tracking: { trackingNumber: normalizedTracking, trackingCarrier: carrier },
      // This route ships an order still awaiting shipment, and only once: a concurrent click / another writer that
      // already shipped it makes this statement `stale` (nothing written, no second notification).
      progressGuard: { supplierId: session.user.id, status: { in: PREPARABLE_STATUS_SPELLINGS } },
      now: shippedAt,
    })
    if (outcome.kind !== "shipped") return { outcome, order: null }

    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: supplierOrderInclude })

    await tx.notification.updateMany({
      where: { userId: session.user.id, orderId, type: "NEW_ORDER", read: false },
      data: { read: true },
    })

    if (order.buyerUserId) {
      await tx.notification.create({
        data: {
          userId: order.buyerUserId,
          type: "ORDER_SHIPPED",
          message: `Your order has shipped · ${order.product.name} · ${carrier} ${normalizedTracking}. Confirm receipt in My orders when satisfied (payouts release 7 days later). Your right of withdrawal remains available during the return window.`,
          orderId: order.id,
        },
      })
    }

    await recordOrderTrackingEvent(
      {
        orderId: order.id,
        eventType: "TRACKING_REGISTERED",
        source: "supplier_mark_shipped",
        trackingCarrier: carrier,
        trackingNumber: normalizedTracking,
        fulfillmentStatus: "SHIPPED",
        verificationMethod: trackingCheck.verifiedBy,
      },
      tx
    )

    return { outcome, order }
  })

  if (!result.order) {
    const { outcome } = result
    console.warn("[supplier-order]", { orderId, action: "mark_shipped", result: outcome.kind, ...("reason" in outcome ? { reason: outcome.reason } : {}) })
    if (outcome.kind === "refused") {
      // The supplier says the parcel left for an order that is closed / never paid: goods may be gone.
      void opsWebhookAlert(
        `[supplier-order] supplier marked order ${orderId} shipped (${carrier} ${normalizedTracking}) but it is ${outcome.reason}: goods may have left — recall or recover. Tracking ${outcome.trackingKept ? "kept" : "not stored (order already had one)"}.`,
      ).catch(() => {})
      return Response.json(
        { error: "This order was refunded or cancelled meanwhile: it can no longer be shipped. Do not send the parcel; support has been alerted.", code: "order_not_shippable" },
        { status: 409 }
      )
    }
    return Response.json({ error: "Order is not awaiting shipment", code: "order_not_shippable" }, { status: 409 })
  }
  const updated = result.order
  if (trackingCheck.verifiedBy === "aftership") {
    // Same registration validateShipTrackingForShip used to do up front — now only once the order really shipped.
    void registerAfterShipTracking({ trackingNumber: normalizedTracking, carrier, orderId, customerEmail: existing.customerEmail })
  }

  void notifyMarketplaceOrderShipped(updated.id, {
    trackingNumber: normalizedTracking,
    carrier,
  })

  if (updated.medusaOrderId) {
    void syncAffisellShipmentToMedusaIfNeeded({
      affisellOrderId: updated.id,
      medusaOrderId: updated.medusaOrderId,
      trackingNumber: normalizedTracking,
      trackingCarrier: carrier,
    })
  }

  const supplierProfile = await prisma.supplierProfile.findUnique({
    where: { userId: session.user.id },
    select: { lightningEnabled: true },
  })

  let payoutTriggered = false
  if (supplierProfile?.lightningEnabled === true) {
    const payout = await triggerLightningPayout(updated.id)
    payoutTriggered = payout.success
  }

  if (!payoutTriggered) {
    triggerOrderTransferRelease(updated.id)
  }

  console.log("[mark-shipped]", {
    orderId: updated.id,
    supplierId: session.user.id,
    payoutTriggered,
  })

  return Response.json({
    order: toSupplierFulfillmentOrderPublic(mapMarketplaceOrder(updated)),
    payoutTriggered,
  })
}
