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

/**
 * Blind order states a tracking push may move to "shipped" — ALLOW-list, everything else is refused (fail closed).
 * Must stay equal to `decideBlindTrackingWrite` (lib/orders/fulfillment-transition.ts, #68): a test compares them as
 * soon as that module exists on the branch. "shipped" itself is handled separately (number / carrier correction).
 */
const BLIND_TRACKING_FROM_STATUSES = ["paid", "fulfilling"] as const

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

  const carrier = tracking_carrier ?? "Carrier"

  // ONE conditional write decides everything (atomic in PostgreSQL: a concurrent identical delivery blocks on the row
  // lock, then re-evaluates this WHERE against the committed row and updates 0 rows — proven on a real PostgreSQL 16,
  // see the test file). Nothing is notified unless THIS request changed the row.
  //  - allow-list (contract shared with #68's `decideBlindTrackingWrite`): only `paid`, `fulfilling` or `shipped`
  //    (carrier / number correction) may become "shipped" — never `pending_payment`, `refunded`, `failed`
  //    (the payout code blocks it; "shipped" would lift the block), `awaiting_manual_payment` (Affisell still owes the
  //    supplier a manual payment; "shipped" would erase that) or any unknown status (fail closed);
  //  - idempotence: an order already "shipped" with the SAME number and carrier is not written again (the HMAC covers
  //    the body only, with no timestamp — retries and replays are neutralised here). Nullable columns get explicit
  //    `null` branches: Prisma's `not` excludes NULL, i.e. SQL `IS DISTINCT FROM` semantics are spelled out.
  const updated = await prisma.blindDropshipOrder.updateMany({
    where: {
      id: item.blindDropshipOrderId,
      OR: [
        { status: { in: [...BLIND_TRACKING_FROM_STATUSES] } },
        {
          status: "shipped",
          OR: [
            { trackingNumber: null },
            { trackingNumber: { not: tracking_number } },
            { trackingCarrier: null },
            { trackingCarrier: { not: carrier } },
          ],
        },
      ],
    },
    data: { trackingNumber: tracking_number, trackingCarrier: carrier, status: "shipped" },
  })
  if (updated.count === 0) {
    // Read AFTER the write, only to word the answer — the decision above did not depend on it.
    const current = await prisma.blindDropshipOrder.findUnique({
      where: { id: item.blindDropshipOrderId },
      select: { status: true, trackingNumber: true, trackingCarrier: true },
    })
    if (current?.status === "shipped" && current.trackingNumber === tracking_number && current.trackingCarrier === carrier) {
      return NextResponse.json({ ok: true, idempotent: true })
    }
    console.warn("[supplier-tracking]", { result: "refused_order_state", sid, status: current?.status ?? "missing" })
    return NextResponse.json({ error: "order_not_shippable", status: current?.status ?? null }, { status: 409 })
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
    carrier: carrier,
    trackingNumber: tracking_number,
  })

  return NextResponse.json({
    ok: true,
    email: emailResult.ok ? "sent" : `skipped:${emailResult.error ?? "unknown"}`,
  })
}
