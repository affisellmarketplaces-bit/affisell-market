import { assertAutoDsStoreConfigured, getAutoDsConfig } from "@/lib/autods/config"
import {
  buildAutoDsCreateOrderPayload,
  extractAutoDsOrderId,
  mapAutoDsRemoteStatus,
  orderEligibleForAutoDs,
} from "@/lib/autods/build-create-order-payload"
import type { AutoDsCreateOrderPayload, AutoDsSubmitResult } from "@/lib/autods/types"
import {
  AUTODS_REFUSED_STATUS,
  AUTODS_UNCERTAIN_STATUS,
  classifyAutoDsCreateStatus,
} from "@/lib/autods/create-order-outcome"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import { whereOrderAccepts } from "@/lib/orders/order-write-guard"
import { prisma } from "@/lib/prisma"
import { guardRefusalCode, guardSupplierPurchase } from "@/lib/supplier-purchase/guard.server"

async function postAutoDsOrder(
  url: string,
  apiKey: string,
  payload: AutoDsCreateOrderPayload
): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  })

  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    body = null
  }

  return { status: res.status, body }
}

/** Idempotent: create AutoDS order once per Affisell paid order. */
export async function submitPaidOrderToAutoDS(orderId: string): Promise<AutoDsSubmitResult> {
  const config = getAutoDsConfig()
  if (!config) {
    return { ok: false, error: "autods_not_configured", retryable: false }
  }

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { product: true },
  })

  if (!order) return { ok: false, error: "order_not_found", retryable: false }
  if (order.status !== "paid") return { ok: false, error: "order_not_paid", retryable: false }
  if (order.autodsOrderId) {
    return {
      ok: true,
      autodsOrderId: order.autodsOrderId,
      status: order.autodsStatus ?? "PROCESSING",
      alreadyExists: true,
    }
  }

  if (!orderEligibleForAutoDs(order.product)) {
    return { ok: false, error: "product_not_autods", retryable: false }
  }

  if (order.listingKindSnapshot && order.listingKindSnapshot !== "PHYSICAL") {
    return { ok: false, error: "non_physical_order", retryable: false }
  }

  try {
    assertAutoDsStoreConfigured(config)
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "autods_store_misconfigured",
      retryable: false,
    }
  }

  // AutoDS auto-order spends money at the source marketplace: it goes through the central supplier-purchase lock like
  // every other purchase path (policy `autods`, closed by default; claim once per order; order money fence; a timeout
  // or a 5xx is `uncertain` and NEVER re-sent automatically — it used to be re-POSTed on the next trigger).
  type Sent = { autodsOrderId: string; remoteStatus: string; existing: boolean } | null
  let guarded: Awaited<ReturnType<typeof guardSupplierPurchase<Sent>>>
  try {
    guarded = await guardSupplierPurchase<Sent>(
      { channel: "autods", path: "autods.submit", keys: [`order:${orderId}`] },
      async () => {
        const claim = await prisma.order.updateMany({
          where: { id: orderId, autodsOrderId: null, status: "paid" },
          data: { autodsStatus: "PENDING" },
        })
        if (claim.count === 0) return { kind: "rejected", error: "autods_claim_failed", value: null }

        let payload: AutoDsCreateOrderPayload
        try {
          payload = buildAutoDsCreateOrderPayload({ order, product: order.product, config })
        } catch (e) {
          await prisma.order.update({ where: { id: orderId }, data: { autodsStatus: "FAILED" } })
          return { kind: "rejected", error: e instanceof Error ? e.message : "payload_build_failed", value: null }
        }

        // An unknown outcome is written UNCERTAIN — never FAILED (ops would re-buy by hand) — and keeps no AutoDS id:
        // a signed AutoDS webhook carrying our `sell_site_order_id` attaches it later (apply-tracking-update.ts).
        const markUncertain = () =>
          prisma.order.update({ where: { id: orderId }, data: { autodsStatus: AUTODS_UNCERTAIN_STATUS } })
        let res: { status: number; body: unknown }
        try {
          res = await postAutoDsOrder(config.createOrderUrl, config.apiKey, payload)
        } catch (e) {
          await markUncertain()
          console.error("[autods]", { orderId, result: "create_uncertain", error: e instanceof Error ? e.message : String(e) })
          return { kind: "uncertain", error: e instanceof Error ? e.message : "autods_network_error", value: null }
        }
        const { status, body } = res
        const outcome = classifyAutoDsCreateStatus(status)
        if (outcome === "uncertain") {
          await markUncertain()
          console.error("[autods]", { orderId, result: "create_uncertain", status })
          return { kind: "uncertain", error: `autods_http_${status}`, value: null }
        }
        if (outcome === "rejected") {
          const detail =
            body && typeof body === "object" && "error" in body
              ? JSON.stringify((body as { error: unknown }).error)
              : `autods_http_${status}`
          await prisma.order.update({ where: { id: orderId }, data: { autodsStatus: AUTODS_REFUSED_STATUS } })
          console.error("[autods]", { orderId, result: "create_rejected", status, detail })
          return { kind: "rejected", error: status === 429 ? "autods_http_429" : detail, value: null }
        }
        const autodsOrderId = extractAutoDsOrderId(body) ?? orderId
        const remoteStatus = mapAutoDsRemoteStatus(body)
        // Supplier facts are always kept (they are what reconciliation and a recall need) …
        await prisma.order.update({ where: { id: orderId }, data: { autodsOrderId, autodsStatus: remoteStatus } })
        // … but the fulfilment facts are written only if the order still accepts shipment facts (#72 machine clause): a
        // refund landing during the call must not put "ORDERED" on a refunded order. The purchase itself is reported
        // (report:supplier-purchase-claims → placed_on_closed_order) and ops are told to cancel it at AutoDS.
        const accepted = await prisma.order.updateMany({
          where: whereOrderAccepts("shipment_facts", orderId),
          data: { fulfilledAt: new Date(), fulfillmentStatus: "ORDERED" },
        })
        if (accepted.count === 0) {
          console.warn("[autods]", { orderId, autodsOrderId, result: "placed_on_closed_order" })
          void opsWebhookAlert(
            `[autods] order ${orderId} was closed while AutoDS placed ${autodsOrderId}: cancel it at AutoDS before it ships`,
          ).catch(() => undefined)
        }
        return { kind: "placed", supplierOrderId: autodsOrderId, value: { autodsOrderId, remoteStatus, existing: status === 200 } }
      },
    )
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "autods_network_error", retryable: false }
  }

  if (guarded.kind === "already_placed") {
    return { ok: true, autodsOrderId: guarded.supplierOrderId, status: order.autodsStatus ?? "PROCESSING", alreadyExists: true }
  }
  if (guarded.kind !== "sent") {
    // Not sent (lock closed, order closed meanwhile, purchase in flight / uncertain, claim store down): never retried
    // automatically from here — a person decides (report:supplier-purchase-claims).
    return { ok: false, error: guardRefusalCode(guarded), retryable: false }
  }
  const o = guarded.outcome
  if (o.kind === "placed") {
    const v = o.value ?? { autodsOrderId: o.supplierOrderId, remoteStatus: "PROCESSING", existing: false }
    return { ok: true, autodsOrderId: v.autodsOrderId, status: v.remoteStatus, alreadyExists: v.existing }
  }
  if (o.kind === "uncertain") return { ok: false, error: `uncertain:${o.error}`, retryable: false }
  // rejected: nothing created — retryable only for 429 (rate limit), as before.
  return { ok: false, error: o.error, retryable: o.error === "autods_http_429" }
}

/** Submit all eligible paid rows for a Stripe checkout session. */
export async function triggerAutoDsForStripeSession(stripeSessionId: string): Promise<void> {
  if (!getAutoDsConfig()) return

  const orders = await prisma.order.findMany({
    where: {
      OR: [{ stripeSessionId }, { stripeSessionId: { startsWith: `${stripeSessionId}:line:` } }],
      status: "paid",
      autodsOrderId: null,
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  })

  for (const row of orders) {
    const result = await submitPaidOrderToAutoDS(row.id)
    if (!result.ok && result.retryable) {
      console.error("[autods]", { orderId: row.id, result: "retryable_failure", error: result.error })
    }
  }
}
