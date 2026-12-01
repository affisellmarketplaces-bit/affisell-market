import { createHmac, timingSafeEqual } from "node:crypto"

import type { Prisma } from "@prisma/client"
import { type NextRequest, NextResponse } from "next/server"
import { z } from "zod"

import { webhookSecretGate } from "@/lib/require-production-secret"
import { notifyMarketplaceOrderShipped } from "@/lib/emails/notify-order-shipped"
import {
  registerPartnerTrackingForCarrierDelivery,
} from "@/lib/order-carrier-delivery"
import {
  extractTrackingFromPartnerPayload,
  mapOrderStatusToFulfillment,
  mapOrderStatusToMarketplaceFulfillment,
  parsePartnerOrderStatusPayload,
} from "@/lib/suppliers/order-status"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import { decideMarketplaceShipmentWrite } from "@/lib/orders/fulfillment-transition"
import { prisma } from "@/lib/prisma"
import { recordOrderTrackingEvent } from "@/lib/order-tracking-event"
import { trackingLockWriteFields } from "@/lib/order-tracking-lock.shared"

/** Every spelling of a closed `Order.status` seen in the data (the column is a free, mixed-case string). */
const CLOSED_STATUS_SPELLINGS = ["refunded", "Refunded", "REFUNDED", "cancelled", "Cancelled", "CANCELLED", "canceled", "Canceled", "CANCELED"]

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const webhookSchema = z.object({
  supplierOrderId: z.string().min(1),
  status: z.string().optional(),
  tracking_number: z.string().optional(),
  tracking_url: z.string().optional(),
  trackingNumber: z.string().optional(),
  trackingUrl: z.string().optional(),
  carrier: z.string().optional(),
  providerSlug: z.string().optional(),
  fulfillmentProviderId: z.string().optional(),
  event: z.string().optional(),
})

function verifyWebhookSignature(rawBody: string, signature: string | null): boolean | "missing_prod" {
  const secret = process.env.SUPPLIER_ORDER_WEBHOOK_SECRET?.trim()
  const gate = webhookSecretGate(secret)
  if (gate === "missing_prod") return "missing_prod"
  if (gate === "missing_sig") return true
  if (!secret || !signature) return false
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex")
  const sig = signature.replace(/^sha256=/, "")
  try {
    return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(sig, "hex"))
  } catch {
    return false
  }
}

export async function POST(req: NextRequest) {
  const rawBody = await req.text()
  const signature = req.headers.get("x-affisell-signature") ?? req.headers.get("x-signature")

  const sigCheck = verifyWebhookSignature(rawBody, signature)
  if (sigCheck === "missing_prod") {
    return NextResponse.json({ error: "webhook_secret_not_configured" }, { status: 503 })
  }
  if (!sigCheck) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 401 })
  }

  let json: unknown
  try {
    json = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 })
  }

  const parsed = webhookSchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: "validation", details: parsed.error.flatten() }, { status: 400 })
  }

  const data = parsed.data
  const job = await prisma.supplierFulfillmentOrder.findFirst({
    where: {
      supplierOrderId: data.supplierOrderId,
      ...(data.fulfillmentProviderId
        ? { fulfillmentProviderId: data.fulfillmentProviderId }
        : data.providerSlug
          ? { provider: { slug: data.providerSlug } }
          : {}),
    },
    include: { lines: true },
  })

  if (!job) {
    return NextResponse.json({ error: "job_not_found" }, { status: 404 })
  }

  const statusValue = data.status
    ? parsePartnerOrderStatusPayload({ status: data.status })
    : parsePartnerOrderStatusPayload(json)
  const tracking = extractTrackingFromPartnerPayload({
    ...((json && typeof json === "object" ? json : {}) as object),
    tracking_number: data.tracking_number ?? data.trackingNumber,
    tracking_url: data.tracking_url ?? data.trackingUrl,
  })

  const prismaStatus = mapOrderStatusToFulfillment(statusValue)
  const lineFulfillment = mapOrderStatusToMarketplaceFulfillment(statusValue)

  await prisma.supplierFulfillmentOrder.update({
    where: { id: job.id },
    data: {
      status: prismaStatus,
      rawResponse: json as Prisma.InputJsonValue,
      processedAt: new Date(),
    },
  })

  for (const line of job.lines) {
    const marketplaceOrder = await prisma.order.findUnique({
      where: { id: line.orderId },
      select: {
        id: true,
        shippedAt: true,
        trackingNumber: true,
        trackingLockedAt: true,
        deliveredAt: true,
        fulfillmentStatus: true,
        customerEmail: true,
        status: true,
        paymentSettlementStatus: true,
      },
    })
    const trackingNumber = tracking.trackingNumber ?? line.trackingNumber
    const isShipEvent = statusValue === "SHIPPED" || statusValue === "DELIVERED"
    // A shipment never re-opens an order the money side closed (refunded / cancelled) nor makes an unpaid one look
    // shipped: `Order.status` is a payout-closing signal (lib/orders/fulfillment-transition.ts).
    const decision = marketplaceOrder ? decideMarketplaceShipmentWrite(marketplaceOrder) : { kind: "apply" as const }
    if (decision.kind === "refuse") {
      // Keep the supplier's facts (job status above, line tracking) and the tracking number for a recall / return,
      // but never touch status, dates or the buyer, and alert a person: goods left for an order nobody pays for.
      await prisma.supplierFulfillmentOrderLine.update({
        where: { id: line.id },
        data: { trackingNumber, trackingUrl: tracking.trackingUrl ?? line.trackingUrl },
      })
      if (trackingNumber && !marketplaceOrder?.trackingNumber) {
        await prisma.order.update({
          where: { id: line.orderId },
          data: { trackingNumber, ...(tracking.carrier ? { trackingCarrier: tracking.carrier } : {}) },
        })
      }
      console.warn("[supplier-order-webhook]", {
        result: "shipment_on_closed_order",
        reason: decision.reason,
        orderId: line.orderId,
        status: statusValue,
      })
      if (isShipEvent) {
        void opsWebhookAlert(
          `[supplier-order] ${statusValue} received for order ${line.orderId} (${decision.reason}): goods may have left — recall or recover`,
        )
      }
      continue
    }
    const keepStatus = decision.kind === "keep_status"
    const shippedNow =
      statusValue === "SHIPPED" &&
      Boolean(trackingNumber) &&
      !marketplaceOrder?.shippedAt &&
      !marketplaceOrder?.trackingNumber

    await prisma.supplierFulfillmentOrderLine.update({
      where: { id: line.id },
      data: {
        trackingNumber,
        trackingUrl: tracking.trackingUrl ?? line.trackingUrl,
        fulfilledAt:
          statusValue === "SHIPPED" || statusValue === "DELIVERED"
            ? line.fulfilledAt ?? new Date()
            : line.fulfilledAt,
      },
    })
    // Conditional write (race-safe): a cancellation / refund that lands between the read above and this write wins —
    // the shipment then changes nothing on the order (count 0).
    const written = await prisma.order.updateMany({
      where: {
        id: line.orderId,
        paymentSettlementStatus: { notIn: ["REFUNDED", "REFUND_PENDING_CLAWBACK", "CANCELLED"] },
        status: { notIn: CLOSED_STATUS_SPELLINGS },
      },
      data: {
        fulfillmentStatus: lineFulfillment,
        ...(trackingNumber ? { trackingNumber } : {}),
        ...(tracking.carrier ? { trackingCarrier: tracking.carrier } : {}),
        ...(isShipEvent
          ? {
              // A dispute is open: the shipment facts are recorded, the "disputed" status stays.
              ...(keepStatus ? {} : { status: "shipped" }),
              shippedAt: marketplaceOrder?.shippedAt ?? new Date(),
              fulfilledAt: new Date(),
            }
          : {}),
        ...(trackingNumber && !marketplaceOrder?.trackingLockedAt
          ? trackingLockWriteFields("partner")
          : {}),
      },
    })
    if (written.count === 0) {
      console.warn("[supplier-order-webhook]", { result: "order_closed_meanwhile", orderId: line.orderId })
      continue
    }

    if (trackingNumber && (shippedNow || !marketplaceOrder?.trackingNumber)) {
      void registerPartnerTrackingForCarrierDelivery({
        orderId: line.orderId,
        trackingNumber,
        carrier: tracking.carrier,
        customerEmail: marketplaceOrder?.customerEmail,
      })
    }

    if (shippedNow && trackingNumber) {
      await recordOrderTrackingEvent({
        orderId: line.orderId,
        eventType: "TRACKING_REGISTERED",
        source: "supplier_fulfillment_webhook",
        trackingCarrier: tracking.carrier,
        trackingNumber,
        fulfillmentStatus: "SHIPPED",
        verificationMethod: "partner",
        payload: { supplierOrderId: data.supplierOrderId, status: statusValue },
      })
    } else if (
      trackingNumber &&
      marketplaceOrder?.trackingNumber &&
      marketplaceOrder.trackingNumber !== trackingNumber
    ) {
      await recordOrderTrackingEvent({
        orderId: line.orderId,
        eventType: "TRACKING_UPDATED",
        source: "supplier_fulfillment_webhook",
        trackingCarrier: tracking.carrier,
        trackingNumber,
        fulfillmentStatus: lineFulfillment,
        verificationMethod: "partner",
        payload: {
          previousTrackingNumber: marketplaceOrder.trackingNumber,
          supplierOrderId: data.supplierOrderId,
        },
      })
    }

    if (shippedNow && trackingNumber) {
      void notifyMarketplaceOrderShipped(line.orderId, {
        trackingNumber,
        trackingUrl: tracking.trackingUrl ?? line.trackingUrl,
        carrier: tracking.carrier,
      })
    }
  }

  return NextResponse.json({
    ok: true,
    supplierFulfillmentOrderId: job.id,
    status: statusValue,
  })
}
