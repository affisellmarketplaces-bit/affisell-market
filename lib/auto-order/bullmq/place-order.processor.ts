import { purchaseChannelForProviderType } from "@/lib/supplier-purchase/channels"
import { settleHeldAfterPlacement } from "@/lib/supplier-purchase/guard.server"
import { supplierPurchaseDecision } from "@/lib/supplier-purchase/policy"
import { placeOrderViaSupplierAdapter } from "@/lib/suppliers/place-order-bridge"
import { isNonRetryablePlaceOrderError, NonRetryablePlaceOrderError } from "@/lib/suppliers/place-order-errors"
import { loadIdempotentPlaceOrderResult } from "@/lib/suppliers/place-order-idempotency"
import { MarginTooLowError } from "@/lib/suppliers/base.adapter"
import { applySupplierPlaceOrderResult } from "@/lib/auto-order/apply-place-result"
import { finalizeAutoFulfillmentBatch } from "@/lib/auto-order/batch-finalize"
import { logAutoOrder } from "@/lib/auto-order/telemetry"
import type { PlaceSupplierOrderJobData } from "@/lib/auto-order/bullmq/place-order.types"

export async function processPlaceSupplierOrderJob(
  data: PlaceSupplierOrderJobData
): Promise<void> {
  const { supplierFulfillmentOrderId, batchId, paymentReference, ...rest } = data
  const input = { ...rest, batchId }

  const cached = await loadIdempotentPlaceOrderResult(supplierFulfillmentOrderId)
  if (cached) {
    logAutoOrder("place_order_idempotent_skip", { supplierFulfillmentOrderId })
    await applySupplierPlaceOrderResult({
      supplierFulfillmentOrderId,
      batchId,
      providerId: input.group.providerId,
      group: input.group,
      placed: cached,
      paymentReference,
    })
    await finalizeAutoFulfillmentBatch(batchId)
    return
  }

  // The engine checked the channel when it queued this job, but a job runs later and is retried with backoff:
  // closing the channel (kill switch, SUPPLIER_PURCHASE_CHANNELS, master switch) must stop it NOW, not after the
  // queue drains. Only the ADAPTER's channel is re-checked: a supplier payment made by the engine is already done,
  // and its claim is stored `uncertain` (never re-claimable), so the order lands on MANUAL_REQUIRED for a person.
  const adapterChannel = purchaseChannelForProviderType(input.group.channel)
  const decision = adapterChannel ? supplierPurchaseDecision(process.env, adapterChannel) : null
  if (decision && !decision.allowed) {
    const refused = {
      supplierOrderId: null,
      status: "FAILED" as const,
      errorMessage: `supplier_purchase_blocked:${decision.reason}`,
    }
    // Always logged (logAutoOrder is development-only): a refused job is a paid order that now needs a person.
    console.warn("[supplier-purchase]", {
      result: "place_order_blocked_at_execution",
      supplierFulfillmentOrderId,
      channel: adapterChannel,
      reason: decision.reason,
    })
    await settleHeldClaimIfAny(data, refused)
    await applySupplierPlaceOrderResult({
      supplierFulfillmentOrderId,
      batchId,
      providerId: input.group.providerId,
      group: input.group,
      placed: refused,
      paymentReference,
    })
    await finalizeAutoFulfillmentBatch(batchId)
    return
  }

  let placed
  try {
    placed = await placeOrderViaSupplierAdapter(input)
  } catch (e) {
    if (e instanceof MarginTooLowError || isNonRetryablePlaceOrderError(e)) {
      placed = {
        supplierOrderId: null,
        status: "FAILED" as const,
        errorMessage: e instanceof Error ? e.message : String(e),
      }
    } else {
      throw e
    }
  }

  if (placed.status === "FAILED" && placed.errorMessage && isNonRetryablePlaceOrderError(new Error(placed.errorMessage))) {
    await applySupplierPlaceOrderResult({
      supplierFulfillmentOrderId,
      batchId,
      providerId: input.group.providerId,
      group: input.group,
      placed,
      paymentReference,
    })
    await settleHeldClaimIfAny(data, placed)
    await finalizeAutoFulfillmentBatch(batchId)
    throw new NonRetryablePlaceOrderError(placed.errorMessage)
  }

  await settleHeldClaimIfAny(data, placed)
  await applySupplierPlaceOrderResult({
    supplierFulfillmentOrderId,
    batchId,
    providerId: input.group.providerId,
    group: input.group,
    placed,
    paymentReference,
  })

  await finalizeAutoFulfillmentBatch(batchId)
}

/** The engine paid under a held claim: settle what an adapter without its own guard left claimed (no-op otherwise). */
async function settleHeldClaimIfAny(
  data: PlaceSupplierOrderJobData,
  placed: { supplierOrderId: string | null; status: string; errorMessage?: string | null },
): Promise<void> {
  if (!data.purchaseClaimToken) return
  const keys = [...new Set(data.group.lines.map((l) => `order:${l.orderId}`))]
  await settleHeldAfterPlacement({ keys, token: data.purchaseClaimToken }, placed)
}
