import { createHmac, timingSafeEqual } from "node:crypto"

import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"

import { sendBlindDropshipShippedEmail } from "@/lib/blind-dropship-shipped-email"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

const bodySchema = z
  .object({
    supplier_order_id: z.string().min(1),
    tracking_number: z.string().min(1),
    tracking_carrier: z.string().min(1).optional(),
  })
  .strict()

/** Order states a tracking push may never move to "shipped". */
const TRACKING_REFUSED_STATUSES = ["pending_payment", "refunded", "cancelled", "canceled"] as const

function verifyHmac(secret: string, raw: string, sigHeader: string | null): boolean {
  if (!sigHeader) return false
  const expected = createHmac("sha256", secret).update(raw, "utf8").digest("hex")
  const provided = sigHeader.replace(/^sha256=/i, "").trim()
  if (provided.length !== expected.length) return false
  try {
    return timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(expected, "utf8"))
  } catch {
    return false
  }
}

export async function POST(req: NextRequest) {
  const sid = req.nextUrl.searchParams.get("sid")?.trim()
  if (!sid) {
    return NextResponse.json({ error: "Missing sid query (blind supplier config id)" }, { status: 400 })
  }

  const raw = await req.text()

  const supplier = await prisma.blindDropshipSupplier.findUnique({ where: { id: sid } })
  if (!supplier) {
    return NextResponse.json({ error: "Unknown supplier endpoint" }, { status: 404 })
  }
  const cfg = (supplier.config ?? {}) as Record<string, unknown>
  const secret = typeof cfg.webhookSecret === "string" ? cfg.webhookSecret.trim() : ""
  if (!secret) {
    return NextResponse.json({ error: "Webhook secret not configured on supplier profile" }, { status: 501 })
  }

  const sig = req.headers.get("x-signature") ?? req.headers.get("x-webhook-signature")
  if (!verifyHmac(secret, raw, sig)) {
    console.warn("Tentative webhook forgé", { sid, hasSig: Boolean(sig) })
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 })
  }

  let json: unknown
  try {
    json = JSON.parse(raw) as unknown
  } catch {
    return NextResponse.json({ error: "Body must be JSON" }, { status: 400 })
  }
  const parsed = bodySchema.safeParse(json)
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid body", details: parsed.error.flatten() }, { status: 400 })
  }
  const { supplier_order_id, tracking_number, tracking_carrier } = parsed.data

  const item = await prisma.blindDropshipOrderItem.findFirst({
    where: {
      supplierOrderId: supplier_order_id,
      blindDropshipSupplierId: sid,
    },
    include: { order: { select: { id: true, customerEmail: true, buyerUserId: true } } },
  })
  if (!item) {
    return NextResponse.json({ error: "Order line not found for supplier_order_id" }, { status: 404 })
  }

  // Idempotent: a supplier retry (timeout) or a replayed delivery of the SAME tracking number changes nothing and
  // notifies nobody again. (The HMAC covers the body only, with no timestamp: replay is neutralised here.)
  const current = await prisma.blindDropshipOrder.findUnique({
    where: { id: item.blindDropshipOrderId },
    select: { status: true, trackingNumber: true, trackingCarrier: true },
  })
  if (!current) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 })
  }
  if (
    current.status === "shipped" &&
    current.trackingNumber === tracking_number &&
    (current.trackingCarrier ?? "Carrier") === (tracking_carrier ?? "Carrier")
  ) {
    return NextResponse.json({ ok: true, idempotent: true })
  }

  // State guard (conditional write, race-safe): an unpaid, refunded or cancelled order is never turned into "shipped".
  // Before, a tracking push on a `pending_payment` order made it "shipped", so Stripe's later payment confirmation
  // (which requires `pending_payment`) was never applied; on a refunded order it re-opened the payout state.
  const updated = await prisma.blindDropshipOrder.updateMany({
    where: { id: item.blindDropshipOrderId, status: { notIn: [...TRACKING_REFUSED_STATUSES] } },
    data: {
      trackingNumber: tracking_number,
      trackingCarrier: tracking_carrier ?? "Carrier",
      status: "shipped",
    },
  })
  if (updated.count === 0) {
    console.warn("[supplier-tracking]", { result: "refused_order_state", sid, status: current.status })
    return NextResponse.json({ error: "order_not_shippable", status: current.status }, { status: 409 })
  }

  if (item.order.buyerUserId) {
    await prisma.notification.create({
      data: {
        userId: item.order.buyerUserId,
        type: "ORDER_SHIPPED",
        message: `Your blind dropship order has shipped · ${tracking_carrier ?? "Carrier"} ${tracking_number}. Confirm receipt in My orders when satisfied (merchant payouts after 7 days). Withdrawal rights remain during the return window.`,
        orderId: null,
      },
    })
  }

  const emailResult = await sendBlindDropshipShippedEmail({
    to: item.order.customerEmail,
    orderId: item.order.id,
    carrier: tracking_carrier ?? "Carrier",
    trackingNumber: tracking_number,
  })

  return NextResponse.json({
    ok: true,
    email: emailResult.ok ? "sent" : `skipped:${emailResult.error ?? "unknown"}`,
  })
}
