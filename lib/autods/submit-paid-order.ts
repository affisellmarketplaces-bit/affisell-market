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
import { decideAutoDsPreCall, parseLegacyCutoff, runAutoDsLookup } from "@/lib/autods/pre-call-check"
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
      { channel: "autods", path: "autods.submit", keys: [`order:${orderId}`], sentReferences: [orderId] }, // sell_site_order_id
      async () => {
        // PRE-CALL protection (under the reservation): an order that may already exist at AutoDS is never re-sent.
        const pre = decideAutoDsPreCall({
          orderCreatedAt: order.createdAt,
          legacyCutoff: parseLegacyCutoff(process.env.AUTODS_LEGACY_FEED_RETIRED_AT),
          lookup: await runAutoDsLookup(orderId),
        })
        if (pre.action === "attach_existing") {
          const attached = await prisma.order.updateMany({
            where: { id: orderId, OR: [{ autodsOrderId: null }, { autodsOrderId: pre.autodsOrderId }] },
            data: { autodsOrderId: pre.autodsOrderId, autodsStatus: "PROCESSING" },
          })
          console.warn("[autods]", { orderId, autodsOrderId: pre.autodsOrderId, result: "pre_call_found_existing", attached: attached.count })
          return { kind: "placed", supplierOrderId: pre.autodsOrderId, value: { autodsOrderId: pre.autodsOrderId, remoteStatus: "PROCESSING", existing: true } }
        }
        if (pre.action === "do_not_send") {
          console.warn("[autods]", { orderId, result: "pre_call_refused", reason: pre.reason })
          // Nothing was sent: the claim is released (rejected = nothing created) and the order goes to ops.
          await prisma.order.updateMany({
            where: { id: orderId, autodsOrderId: null },
            data: { fulfillmentStatus: "MANUAL_REQUIRED", fulfillmentErrors: [{ supplierPurchase: pre.reason }] },
          })
          return { kind: "rejected", error: pre.reason, value: null }
        }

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

        // Every write below is CONDITIONAL on the order still having no AutoDS id (R1, R4): a signed AutoDS webhook may
        // attach the real id WHILE this call is in flight (attach-orphan-event.server.ts). What it attached is a
        // supplier fact and is never overwritten — neither by UNCERTAIN / FAILED nor by another id.
        const noIdYet = { id: orderId, autodsOrderId: null }
        // Unknown outcome: UNCERTAIN, never FAILED (ops would re-buy by hand); no AutoDS id: a signed AutoDS webhook
        // carrying our `sell_site_order_id` attaches it later.
        const markUncertain = () =>
          prisma.order.updateMany({ where: noIdYet, data: { autodsStatus: AUTODS_UNCERTAIN_STATUS } })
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
          await prisma.order.updateMany({ where: noIdYet, data: { autodsStatus: AUTODS_REFUSED_STATUS } })
          console.error("[autods]", { orderId, result: "create_rejected", status, detail })
          return { kind: "rejected", error: status === 429 ? "autods_http_429" : detail, value: null }
        }
        const extracted = extractAutoDsOrderId(body)?.trim() || null
        const remoteStatus = mapAutoDsRemoteStatus(body)
        // The order IS created (2xx) — the fulfilment facts follow the machine clause either way (D3) …
        const accepted = await prisma.order.updateMany({
          where: whereOrderAccepts("shipment_facts", orderId),
          data: { fulfilledAt: new Date(), fulfillmentStatus: "ORDERED" },
        })
        if (accepted.count === 0) {
          console.warn("[autods]", { orderId, autodsOrderId: extracted, result: "placed_on_closed_order" })
          void opsWebhookAlert(
            `[autods] order ${orderId} was closed while AutoDS placed it (${extracted ?? "id unknown"}): cancel it at AutoDS before it ships`,
          ).catch(() => undefined)
        }
        if (!extracted) {
          // R4: 2xx WITHOUT a readable AutoDS id. Our own id is NOT written as the AutoDS id any more (later webhooks
          // carry AutoDS's real id and could then never find nor attach the order). The order exists: PENDING without
          // id, claim `uncertain` (placed_without_id) — never re-sent, attached by the next signed AutoDS webhook.
          await prisma.order.updateMany({ where: noIdYet, data: { autodsStatus: "PENDING" } })
          console.warn("[autods]", { orderId, result: "placed_without_id", status })
          return { kind: "uncertain", error: "placed_without_id", value: null }
        }
        // R4: the AutoDS id is written only if none is stored, or the same one (idempotent replay).
        const facts = await prisma.order.updateMany({
          where: { id: orderId, OR: [{ autodsOrderId: null }, { autodsOrderId: extracted }] },
          data: { autodsOrderId: extracted, autodsStatus: remoteStatus },
        })
        if (facts.count === 0) {
          const stored = await prisma.order.findUnique({ where: { id: orderId }, select: { autodsOrderId: true } })
          console.error("[autods]", { orderId, result: "autods_id_conflict", stored: stored?.autodsOrderId, answered: extracted })
          void opsWebhookAlert(
            `[autods] order ${orderId}: AutoDS answered id ${extracted} but ${stored?.autodsOrderId ?? "?"} is already attached — two AutoDS orders may exist, check and cancel the duplicate`,
          ).catch(() => undefined)
          return { kind: "uncertain", error: `autods_id_conflict:${extracted}`, value: null }
        }
        const autodsOrderId = extracted
        console.log("[autods]", {
          orderId,
          autodsOrderId,
          autodsStatus: remoteStatus,
          result: status === 200 ? "existing_order" : "created",
        })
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
