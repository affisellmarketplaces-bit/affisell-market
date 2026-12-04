import { randomUUID } from "node:crypto"

import type { ClaimStore, HeldClaim } from "@/lib/supplier-purchase/guard.server"
import type { SupplierPurchaseChannel } from "@/lib/supplier-purchase/policy"

/**
 * A PERSON about to buy an order at a supplier by hand (AutoDS dashboard, supplier site) takes the SAME reservation
 * as the engine, BEFORE the purchase — so the protection acts before any supplier call, not after an AutoDS signal.
 *
 * Measured need (scripts/sql/sim-autods-double-purchase.ts): once the engine re-buy is closed (C7 + pre-call), every
 * remaining double purchase is "the engine bought, then someone bought again without a reservation". The historical
 * feed is retired by #76; what is left is a human. This module makes that human's purchase go through the claim:
 *   reserve → (buy at the supplier) → confirm(supplierOrderId) | abandon(nothing bought) | unsure → uncertain.
 *
 * Rules (A's claim lifecycle, unchanged): the claim is taken only if absent or `rejected` and unpaid; a `placed`
 * order answers `already_placed` (the person must NOT buy); `claimed` / `uncertain` answers `refused` (someone is
 * buying or nobody knows: a person reconciles first). Not subject to the auto-buy switches (a human purchase is not
 * automation) and consumes no daily quota. A claim left `claimed` expires to `uncertain` (K6), never released.
 *
 * Limit, stated: a person who buys WITHOUT calling `reserve` is not stopped by code — that is an operating rule
 * (docs/SUPPLIER-PURCHASES.md); C7 still blocks the key when the supplier's signed event arrives.
 */
export const MANUAL_PURCHASE_PATH = "manual.ops"

export type ManualReserveResult =
  | { kind: "reserved"; held: HeldClaim }
  | { kind: "already_placed"; supplierOrderId: string | null }
  | { kind: "refused"; status: string }
  | { kind: "order_not_purchasable"; detail: string }
  | { kind: "store_unavailable"; error: string }

const keyOf = (orderId: string) => {
  const id = orderId.trim()
  if (!id || /\s/.test(id)) throw new Error("invalid_order_id")
  return `order:${id}`
}

export async function reserveManualSupplierPurchase(args: {
  orderId: string
  channel: SupplierPurchaseChannel
  store: ClaimStore
}): Promise<ManualReserveResult> {
  let key: string
  try {
    key = keyOf(args.orderId)
  } catch (e) {
    return { kind: "store_unavailable", error: (e as Error).message }
  }
  const token = randomUUID()
  try {
    const got = await args.store.tryClaimAll([key], args.channel, MANUAL_PURCHASE_PATH, token, undefined)
    if (got === true) return { kind: "reserved", held: { keys: [key], token } }
    if (typeof got === "object") return { kind: "order_not_purchasable", detail: got.orderNotPurchasable }
    if (got === "daily_limit_reached") return { kind: "refused", status: "daily_limit_reached" }
    const [row] = await args.store.readAll([key])
    if (row?.status === "placed") return { kind: "already_placed", supplierOrderId: row.supplierOrderId }
    return { kind: "refused", status: row?.status ?? "unknown" }
  } catch (e) {
    return { kind: "store_unavailable", error: e instanceof Error ? e.message : String(e) }
  }
}

/** The person bought: records the supplier's order id (required — "bought, id unknown" is `unsure`). */
export async function confirmManualSupplierPurchase(
  held: HeldClaim,
  supplierOrderId: string,
  store: ClaimStore,
): Promise<void> {
  const id = supplierOrderId.trim()
  if (!id) throw new Error("supplier_order_id_required")
  await store.settleAll(held.keys, held.token, "placed", id, null)
}

/**
 * The person did NOT buy (certain): the claim becomes `rejected` (re-claimable). Unsure whether an order was created:
 * `uncertain` — a person reconciles before anyone buys again.
 */
export async function closeManualSupplierPurchase(
  held: HeldClaim,
  outcome: "not_bought" | "unsure",
  store: ClaimStore,
): Promise<void> {
  await store.settleAll(
    held.keys,
    held.token,
    outcome === "not_bought" ? "rejected" : "uncertain",
    null,
    outcome === "not_bought" ? "manual_not_bought" : "manual_unsure",
  )
}
