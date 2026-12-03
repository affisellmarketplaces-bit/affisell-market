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
import { SHIPMENT_SNAPSHOT_SELECT, writeOrderShipment } from "@/lib/orders/guarded-shipment-write.server"
import { prisma } from "@/lib/prisma"
import { recordOrderTrackingEvent } from "@/lib/order-tracking-event"
import { redactSupplierPayload } from "@/lib/suppliers/redact-supplier-payload"
import { trackingLockWriteFields } from "@/lib/order-tracking-lock.shared"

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
      rawResponse: redactSupplierPayload(json) as Prisma.InputJsonValue, // W2: no buyer personal data kept
      processedAt: new Date(),
    },
  })

  for (const line of job.lines) {
    const marketplaceOrder = await prisma.order.findUnique({
      where: { id: line.orderId },
      select: { id: true, customerEmail: true, trackingLockedAt: true, ...SHIPMENT_SNAPSHOT_SELECT },
    })
    if (!marketplaceOrder) continue
    const trackingNumber = tracking.trackingNumber ?? line.trackingNumber
    const isShipEvent = statusValue === "SHIPPED" || statusValue === "DELIVERED"

    // State machine step 3: the guarded shipment writer replaces #68's local decision + conditional write. It closes
    // #68's two remaining gaps — a dispute opened between the read and the write is no longer overwritten by "shipped"
    // (the status write is conditional on "not disputed"), and the first shipment is CLAIMED in the database, so two
    // concurrent deliveries of the same webhook send ONE buyer e-mail / carrier registration / TRACKING_REGISTERED.
    const outcome = await writeOrderShipment(prisma, {
      orderId: line.orderId,
      snapshot: marketplaceOrder,
      isShipEvent,
      facts: {
        fulfillmentStatus: lineFulfillment,
        ...(trackingNumber ? { trackingNumber } : {}),
        ...(tracking.carrier ? { trackingCarrier: tracking.carrier } : {}),
        ...(trackingNumber && !marketplaceOrder.trackingLockedAt ? trackingLockWriteFields("partner") : {}),
      },
      tracking: { trackingNumber: trackingNumber ?? null, trackingCarrier: tracking.carrier },
    })

    if (outcome.kind === "refused") {
      // Keep the supplier's facts (job status above, line tracking) and the tracking number for a recall / return,
      // but never touch status, dates or the buyer, and alert a person: goods left for an order nobody pays for.
      await prisma.supplierFulfillmentOrderLine.update({
        where: { id: line.id },
        data: { trackingNumber, trackingUrl: tracking.trackingUrl ?? line.trackingUrl },
      })
      console.warn("[supplier-order-webhook]", {
        result: outcome.reason === "closed_meanwhile" ? "order_closed_meanwhile" : "shipment_on_closed_order",
        reason: outcome.reason,
        orderId: line.orderId,
        status: statusValue,
      })
      if (isShipEvent) {
        void opsWebhookAlert(
          `[supplier-order] ${statusValue} received for order ${line.orderId} (${outcome.reason}): goods may have left — recall or recover`,
        )
      }
      continue
    }

    await prisma.supplierFulfillmentOrderLine.update({
      where: { id: line.id },
      data: {
        trackingNumber,
        trackingUrl: tracking.trackingUrl ?? line.trackingUrl,
        fulfilledAt: isShipEvent ? line.fulfilledAt ?? new Date() : line.fulfilledAt,
      },
    })

    // Same trigger as before (SHIPPED with a tracking number, first time), but the "first time" is the database claim.
    const shippedNow = statusValue === "SHIPPED" && Boolean(trackingNumber) && outcome.first

    // Carrier registration: on the first shipment, or when this request stored the order's first tracking number — both
    // claimed in the database, never decided on the snapshot alone (concurrent duplicates register once).
    const trackingFirst = outcome.kind === "facts_recorded" && outcome.trackingFirst === true
    if (trackingNumber && (shippedNow || trackingFirst)) {
      void registerPartnerTrackingForCarrierDelivery({
        orderId: line.orderId,
        trackingNumber,
        carrier: tracking.carrier,
        customerEmail: marketplaceOrder.customerEmail,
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
      marketplaceOrder.trackingNumber &&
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
