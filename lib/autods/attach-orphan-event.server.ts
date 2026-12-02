import { prisma } from "@/lib/prisma"
import { ATTACH_SUPPLIER_ORDER_SQL, BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL, c7NewClaimStatus } from "@/lib/supplier-purchase/reconcile"
import { ORDER_FENCE_SQL, orderFenceVerdict, type FencedOrderRow } from "@/lib/supplier-purchase/order-fence"
import { AUTODS_UNCERTAIN_STATUS } from "@/lib/autods/create-order-outcome"

/**
 * A SIGNED AutoDS event for an order we never got an AutoDS id for (the create call timed out / answered ambiguously,
 * so the purchase is `uncertain`): AutoDS echoes OUR id (`sell_site_order_id`). That is proof the order exists at
 * AutoDS, so — in ONE transaction — the claim `order:<id>` goes `uncertain`/`claimed` → `placed`, and the order gets
 * its AutoDS id back, so this event and every later one are applied normally (they used to be ignored: the order was
 * looked up by `autodsOrderId` only).
 *
 * Narrow on purpose: only an order whose AutoDS purchase is UNCERTAIN / PENDING and has no AutoDS id yet, only a claim
 * of the `autods` channel that is uncertain or in flight. A refused (`rejected`) or settled purchase is never
 * re-attached; a second delivery changes nothing (idempotent). Never throws. When it cannot attach, it says why and
 * the claim's state: the caller alerts ops (R3) — a signed AutoDS event with our id PROVES an AutoDS order exists.
 */
export type OrphanAttachResult =
  /** `blockedWithoutReservation`: C7 — the AutoDS order existed with NO blocking claim; one was created (ops alerted). */
  | { attached: true; blockedWithoutReservation?: true }
  | { attached: false; reason: "order_not_attachable"; blockedWithoutReservation: true; claimStatus?: string }
  /** `claimStatus`: the claim's state when it could not be attached (`none` = no claim, `unreadable` = read failed). */
  | { attached: false; reason: "invalid" | "claim_not_attachable" | "order_not_attachable" | "failed"; claimStatus?: string }

export async function attachOrphanAutoDsEvent(args: { orderId: string; autodsOrderId: string }): Promise<OrphanAttachResult> {
  const orderId = args.orderId.trim()
  const autodsOrderId = args.autodsOrderId.trim()
  if (!orderId || !autodsOrderId || orderId.length > 200 || autodsOrderId.length > 200)
    return { attached: false, reason: "invalid" }
  const claimStatus = async (): Promise<string> => {
    try {
      const rows = await prisma.$queryRawUnsafe<Array<{ status: string }>>(
        `SELECT "status" FROM "SupplierPurchaseClaim" WHERE "id" = $1`,
        `order:${orderId}`,
      )
      return rows[0]?.status ?? "none"
    } catch {
      return "unreadable"
    }
  }
  try {
    const attached = await prisma.$transaction(async (tx) => {
      const claim = await tx.$executeRawUnsafe(ATTACH_SUPPLIER_ORDER_SQL, `order:${orderId}`, "autods", autodsOrderId)
      if (claim !== 1) {
        // C7: no blocking reservation for an order AutoDS PROVES it holds (no claim, or a `rejected` one) → make the key
        // non-purchasable NOW, in this transaction, whatever happens to the order row (it may have another id or be
        // closed: ops are alerted by the caller). Without this, guardSupplierPurchase would accept a second purchase.
        // A's contract: `placed` only if the order is still purchasable (money fence, rows read FOR SHARE in this
        // transaction) and carries no other AutoDS id; otherwise `uncertain` (human).
        const fenced = await tx.$queryRawUnsafe<FencedOrderRow[]>(ORDER_FENCE_SQL.lock, [orderId])
        const stored = await tx.order.findUnique({ where: { id: orderId }, select: { autodsOrderId: true } })
        const decision = c7NewClaimStatus({
          orderFenceVerdict: orderFenceVerdict([orderId], fenced),
          storedSupplierOrderId: stored?.autodsOrderId ?? null,
          eventSupplierOrderId: autodsOrderId,
        })
        const blockedRows = await tx.$queryRawUnsafe<Array<{ status: string }>>(
          BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL,
          `order:${orderId}`,
          "autods",
          autodsOrderId,
          decision.status,
          decision.reason,
        )
        if (blockedRows.length !== 1) return "claim_not_attachable" as const
        const order = await tx.order.updateMany({
          where: { id: orderId, autodsOrderId: null },
          data: { autodsOrderId, autodsStatus: "PROCESSING" },
        })
        console.error("[autods]", {
          orderId,
          autodsOrderId,
          result: "supplier_order_without_reservation_blocked",
          claimStatus: blockedRows[0]!.status,
          reason: decision.reason,
          orderAttached: order.count === 1,
        })
        return order.count === 1 ? ("blocked_and_attached" as const) : ("blocked_only" as const)
      }
      const order = await tx.order.updateMany({
        where: { id: orderId, autodsOrderId: null, autodsStatus: { in: [AUTODS_UNCERTAIN_STATUS, "PENDING"] } },
        data: { autodsOrderId, autodsStatus: "PROCESSING" },
      })
      if (order.count !== 1) throw new Error("order_not_attachable") // rolls the claim back
      console.log("[autods]", { orderId, autodsOrderId, result: "orphan_event_attached" })
      return true as const
    })
    if (attached === true) return { attached: true }
    if (attached === "blocked_and_attached") return { attached: true, blockedWithoutReservation: true }
    if (attached === "blocked_only")
      return { attached: false, reason: "order_not_attachable", blockedWithoutReservation: true, claimStatus: await claimStatus() }
    return { attached: false, reason: attached, claimStatus: await claimStatus() }
  } catch (e) {
    console.warn("[autods]", {
      orderId,
      autodsOrderId,
      result: "orphan_event_not_attached",
      error: e instanceof Error ? e.message : String(e),
    })
    const reason = e instanceof Error && e.message === "order_not_attachable" ? "order_not_attachable" : "failed"
    return { attached: false, reason, claimStatus: await claimStatus() }
  }
}
