import type { ClaimStore } from "@/lib/supplier-purchase/guard.server"
import { reserveManualSupplierPurchase } from "@/lib/supplier-purchase/manual-reservation"
import type { SupplierPurchaseChannel } from "@/lib/supplier-purchase/policy"

/**
 * The ONE gate every HUMAN fulfilment action passes through (supplier dashboard "preparing" / "shipped", supplier
 * mark-shipped, fulfilment-group tracking by a supplier or an admin): a person who starts fulfilling an order — i.e.
 * buys it somewhere or ships it from stock — takes the order's purchase reservation FIRST, exactly like the engine.
 *
 *   engine already bought (claim `placed` by another path)  → refused `already_purchased` (do NOT buy / ship twice)
 *   someone is buying, or nobody knows (`claimed`/`uncertain`) → refused `purchase_in_progress` (reconcile first)
 *   free (no claim, or `rejected` unpaid)                       → the person's claim is recorded `placed` with the
 *                                                                 reference `human:{actor}` — the engine never buys after
 *   the same person again (their own `human:` claim)            → allowed (idempotent: preparing then shipped)
 *   EXCEPTION, action `ship` on an order the engine already bought → allowed + logged `tracking_after_engine_purchase`:
 *     entering a tracking number is not a purchase, the goods have already moved, and refusing would only hide the
 *     parcel from the buyer; the log is the signal for a person (possible second shipment).
 *
 * Rollout switch `MANUAL_PURCHASE_RESERVATION` = `off` (DEFAULT: nothing read, nothing written — today's behaviour) |
 * `warn` (READ-ONLY: what WOULD be refused is logged `[human-purchase-gate]`, the action goes on) | `enforce`. Anything
 * else is `off`. Switching to `enforce` is an owner decision (it changes what suppliers can click).
 * The gate never throws: a claim store failure in `enforce` refuses (fail closed), in `warn` logs and allows.
 */
export type HumanGateMode = "off" | "warn" | "enforce"
export function humanGateMode(env: Record<string, string | undefined> = process.env): HumanGateMode {
  const v = (env.MANUAL_PURCHASE_RESERVATION ?? "").trim()
  return v === "warn" || v === "enforce" ? v : "off"
}

/** Pseudo-channel recorded on human claims (the column is text; no auto-buy policy, quota or switch applies to it). */
export const HUMAN_CHANNEL = "manual" as unknown as SupplierPurchaseChannel
export const humanReference = (actorId: string) => `human:${actorId}`

export type HumanGateResult =
  | { allowed: true; mode: HumanGateMode; note?: string }
  | { allowed: false; code: "already_purchased" | "purchase_in_progress" | "order_not_purchasable" | "reservation_unavailable"; detail: string }

type Verdict = { ok: true; claimFree: boolean } | { ok: false; code: Exclude<HumanGateResult, { allowed: true }>["code"]; detail: string }

function judge(row: { status: string; supplierOrderId: string | null } | undefined, actorId: string): Verdict {
  if (!row || row.status === "rejected") return { ok: true, claimFree: true }
  if (row.status === "placed")
    return row.supplierOrderId === humanReference(actorId)
      ? { ok: true, claimFree: false }
      : { ok: false, code: "already_purchased", detail: row.supplierOrderId ?? "placed" }
  return { ok: false, code: "purchase_in_progress", detail: row.status }
}

export async function gateHumanFulfilment(args: {
  orderIds: string[]
  actorId: string
  action: "start" | "ship"
  route: string
  mode?: HumanGateMode
  store: () => Promise<ClaimStore>
  log?: (line: Record<string, unknown>) => void
}): Promise<HumanGateResult> {
  const mode = args.mode ?? humanGateMode()
  if (mode === "off") return { allowed: true, mode }
  const log = args.log ?? ((l) => console.warn("[human-purchase-gate]", l))
  const ids = [...new Set(args.orderIds.map((s) => s.trim()).filter(Boolean))].sort()
  let store: ClaimStore
  try {
    store = await args.store()
    const rows = await store.readAll(ids.map((id) => `order:${id}`))
    for (const id of ids) {
      const v = judge(rows.find((r) => r.id === `order:${id}`), args.actorId)
      if (!v.ok && v.code === "already_purchased" && args.action === "ship") {
        log({ result: "tracking_after_engine_purchase", route: args.route, orderId: id, supplierOrderId: v.detail })
        continue
      }
      if (!v.ok) {
        log({ result: mode === "enforce" ? "refused" : "would_refuse_if_enforced", route: args.route, action: args.action, orderId: id, code: v.code })
        if (mode === "enforce") return { allowed: false, code: v.code, detail: v.detail }
      }
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    log({ result: "store_unavailable", route: args.route, mode, detail })
    return mode === "enforce" ? { allowed: false, code: "reservation_unavailable", detail } : { allowed: true, mode, note: "store_unavailable" }
  }
  if (mode === "warn") return { allowed: true, mode }

  // enforce: take every free order's reservation for this person, then record it placed under `human:{actor}`.
  for (const id of ids) {
    const r = await reserveManualSupplierPurchase({ orderId: id, channel: HUMAN_CHANNEL, store })
    if (r.kind === "reserved") {
      try {
        await store.settleAll(r.held.keys, r.held.token, "placed", humanReference(args.actorId), null)
      } catch (e) {
        return { allowed: false, code: "reservation_unavailable", detail: e instanceof Error ? e.message : String(e) }
      }
      continue
    }
    if (r.kind === "already_placed" && r.supplierOrderId === humanReference(args.actorId)) continue
    if (r.kind === "already_placed" && args.action === "ship") continue // logged above (tracking after engine purchase)
    const code =
      r.kind === "already_placed" ? "already_purchased" : r.kind === "order_not_purchasable" ? "order_not_purchasable" : r.kind === "refused" ? "purchase_in_progress" : "reservation_unavailable"
    log({ result: "refused", route: args.route, action: args.action, orderId: id, code })
    return { allowed: false, code, detail: "detail" in r ? r.detail : "status" in r ? r.status : r.kind }
  }
  return { allowed: true, mode }
}

/** HTTP answer for a refusal (409; language-neutral code — the UI translates). */
export function humanGateRefusal(r: Extract<HumanGateResult, { allowed: false }>): Response {
  return Response.json({ error: "supplier_purchase_reservation", code: r.code }, { status: 409 })
}
