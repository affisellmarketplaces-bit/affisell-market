import { prisma } from "@/lib/prisma"
import { ATTACH_SUPPLIER_ORDER_SQL } from "@/lib/supplier-purchase/reconcile"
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
  | { attached: true }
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
      if (claim !== 1) return "claim_not_attachable" as const
      const order = await tx.order.updateMany({
        where: { id: orderId, autodsOrderId: null, autodsStatus: { in: [AUTODS_UNCERTAIN_STATUS, "PENDING"] } },
        data: { autodsOrderId, autodsStatus: "PROCESSING" },
      })
      if (order.count !== 1) throw new Error("order_not_attachable") // rolls the claim back
      console.log("[autods]", { orderId, autodsOrderId, result: "orphan_event_attached" })
      return true as const
    })
    if (attached === true) return { attached: true }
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
