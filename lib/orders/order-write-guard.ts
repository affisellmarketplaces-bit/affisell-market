import type { Prisma } from "@prisma/client"

import { transitionOrder } from "@/lib/orders/order-state-machine"

/**
 * DATABASE FORM of the order → money state machine (`order-state-machine.ts`) for fulfilment writes. Pure.
 *
 * The machine decides on a snapshot read BEFORE the write. Between that read and the write, a refund, a cancellation or
 * a dispute can land (another request, another cron). A plain `order.update({ where: { id } })` then overwrites the
 * newer state — the #68 defect class. The conditions below are the same rules expressed as a `where` clause, so the
 * check and the write are ONE statement: whatever happened in between, the row is only written if, at the moment of the
 * write, the machine would still accept the event. `order-write-guard.test.ts` evaluates each clause on every state of
 * the compatibility grid and proves it accepts exactly the states the machine accepts.
 *
 * `Order.status` is a free string with mixed case in the data, so the lists carry the spellings found in the database
 * (lower / Title / UPPER). A spelling outside them (e.g. "rEfUnDeD") is closed for the machine but not for the clause;
 * none exists today — the limit is pinned by a test.
 */

export const CLOSED_SETTLEMENTS = ["REFUNDED", "REFUND_PENDING_CLAWBACK", "CANCELLED"] as const

const spellings = (...words: string[]) => words.flatMap((w) => [w, w[0]!.toUpperCase() + w.slice(1), w.toUpperCase()])

export const CLOSED_STATUS_SPELLINGS = spellings("refunded", "cancelled", "canceled")
export const DISPUTED_STATUS_SPELLINGS = spellings("disputed")
export const COMPLETED_STATUS_SPELLINGS = spellings("completed")
/** Statuses that, with a PENDING settlement, mean "never paid" (same set as `isUnpaid`, plus the empty status). */
export const UNPAID_STATUS_SPELLINGS = ["", ...spellings("pending", "pending_payment", "awaiting_payment", "payment_failed")]
export const PREPARABLE_STATUS_SPELLINGS = spellings("paid", "preparing")
/** Statuses on which "the supplier order is placed" may write status "fulfilling" (never backwards from shipped…). */
export const SUPPLIER_ORDERABLE_STATUS_SPELLINGS = spellings("paid", "preparing", "fulfilling")
/** Statuses a supplier may (re-)declare a shipment on by hand: awaiting shipment, or shipped (tracking correction). */
export const SHIPPABLE_STATUS_SPELLINGS = spellings("paid", "preparing", "shipped")

/** The machine's `isClosed`, as a condition that must hold at write time. */
function notClosed(): Prisma.OrderWhereInput {
  return {
    paymentSettlementStatus: { notIn: [...CLOSED_SETTLEMENTS] },
    status: { notIn: CLOSED_STATUS_SPELLINGS },
  }
}

/** The machine's `isUnpaid`, negated. */
function notUnpaid(): Prisma.OrderWhereInput {
  return { NOT: { paymentSettlementStatus: "PENDING", status: { in: UNPAID_STATUS_SPELLINGS } } }
}

export type GuardedOrderWrite =
  /** Shipping FACTS only (tracking, carrier, dates, fulfilment status) — never the status. Refused on a closed order. */
  | "shipment_facts"
  /** status → "shipped" (with the facts). Refused on closed, unpaid, disputed (keeps "disputed") and completed orders. */
  | "shipped_status"
  /** status → "preparing" (supplier order placed). Only from paid / preparing; refused on closed, unpaid, disputed. */
  | "preparing_status"

/** `where` clause under which `kind` may be written to `orderId` (or to each of `orderIds`). */
export function whereOrderAccepts(kind: GuardedOrderWrite, orderId: string | readonly string[]): Prisma.OrderWhereInput {
  const id = typeof orderId === "string" ? orderId : { in: [...orderId] }
  switch (kind) {
    case "shipment_facts":
      return { id, ...notClosed() }
    case "shipped_status":
      return {
        id,
        AND: [
          notClosed(),
          notUnpaid(),
          { status: { notIn: [...DISPUTED_STATUS_SPELLINGS, ...COMPLETED_STATUS_SPELLINGS] } },
        ],
      }
    case "preparing_status":
      return { id, AND: [notClosed(), notUnpaid(), { status: { in: PREPARABLE_STATUS_SPELLINGS } }] }
  }
}

/**
 * Lines of a supplier purchase that must NOT be bought (goods would leave for an order nobody pays for): the machine
 * refuses `fulfilment_started` for a money reason — closed (refunded / cancelled), never paid, or disputed. A line
 * already further in the pipeline ("fulfilling", "preparing", "shipped") is not a money reason and is not blocked.
 */
export function ordersBlockingSupplierPurchase(
  orders: ReadonlyArray<{ id: string; status: string; paymentSettlementStatus: string }>,
): Array<{ id: string; reason: "order_closed" | "order_unpaid" | "dispute_open" }> {
  const out: Array<{ id: string; reason: "order_closed" | "order_unpaid" | "dispute_open" }> = []
  for (const o of orders) {
    const t = transitionOrder({ status: o.status, paymentSettlementStatus: o.paymentSettlementStatus }, { type: "fulfilment_started" })
    if (t.outcome === "refuse" && (t.reason === "order_closed" || t.reason === "order_unpaid" || t.reason === "dispute_open")) {
      out.push({ id: o.id, reason: t.reason })
    }
  }
  return out
}

/**
 * DATABASE form of "may this order still be bought from a supplier?" — the same rule as
 * `ordersBlockingSupplierPurchase` (machine refuses `fulfilment_started` for a money reason: closed, never paid,
 * disputed), as a `where` clause, so a LIST of orders offered to a purchasing partner (e.g. the WooCommerce-compatible
 * order feed AutoDS imports from) can never include an order nobody pays for. Proven equal to
 * `ordersBlockingSupplierPurchase` on the status × settlement grid (`order-write-guard.test.ts`).
 */
export function whereOrderPurchasable(): Prisma.OrderWhereInput {
  return { AND: [notClosed(), notUnpaid(), { status: { notIn: DISPUTED_STATUS_SPELLINGS } }] }
}

/**
 * DATABASE form of "may money still leave Affisell for this order?" (step 4: Lightning claim). Same rule as the
 * payout readers (`isOrderClosedForPayout` + never-paid + dispute status): refused on a closed order (refunded /
 * cancelled, by status OR settlement), on a never-paid order and on a disputed one. The dispute HOLD in the ledger is
 * checked separately by the payout paths (it is not an `Order` column). Put in the CLAIM statement, so a refund that
 * lands between the payout's read and its claim wins — no transfer is even attempted.
 */
export function whereOrderPayable(orderId: string): Prisma.OrderWhereInput {
  return { id: orderId, AND: [notClosed(), notUnpaid(), { status: { notIn: DISPUTED_STATUS_SPELLINGS } }] }
}

/**
 * The settlement may become SETTLED after transfers succeed only if it is not a refund / cancellation state — the
 * statement form of `settlementAfterTransfersSucceeded` (G3: the settlement never goes back from a refund). Evaluated
 * at write time, so a refund recorded while the transfers ran is never overwritten.
 */
export const SETTLEMENT_MAY_SETTLE: Prisma.OrderWhereInput = {
  paymentSettlementStatus: { notIn: [...CLOSED_SETTLEMENTS, "PARTIALLY_REFUNDED"] },
}

/**
 * Step 4: "the supplier order is placed" may move the order to "fulfilling" only while it may still be bought
 * (`whereOrderPurchasable`: not closed, not never-paid, not disputed) AND it is not already further along (paid /
 * preparing / fulfilling only — a late replay must never move a shipped order back to "fulfilling").
 */
export function whereOrderMayRecordSupplierOrder(orderId: string): Prisma.OrderWhereInput {
  return { AND: [{ id: orderId }, whereOrderPurchasable(), { status: { in: SUPPLIER_ORDERABLE_STATUS_SPELLINGS } }] }
}
