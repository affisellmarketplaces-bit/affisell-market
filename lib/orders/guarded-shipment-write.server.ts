import type { Prisma } from "@prisma/client"

import { transitionOrder } from "@/lib/orders/order-state-machine"
import { whereOrderAccepts } from "@/lib/orders/order-write-guard"

/**
 * ONE way to write a shipment on a marketplace `Order` (state machine adoption, step 2). Used by the partner status
 * cron (`sync-order-status.ts`), AutoDS (`apply-tracking-update.ts`) and the fulfilment orchestrator.
 *
 * 1. Decide on the snapshot with the machine (`transitionOrder(…, shipped)`): a closed or never-paid order is refused.
 * 2. Write with CONDITIONAL statements (`whereOrderAccepts`) so a refund / cancellation / dispute that lands between
 *    the read and the write wins — the write then touches nothing that matters (the #68 race, closed for every writer).
 * 3. The "first shipment" is CLAIMED by the database: only the statement that moves `shippedAt` from NULL to a date
 *    reports `first: true`. Two deliveries of the same event (webhook retry, two cron runs, AutoDS + poller) can both
 *    run: exactly one wins the claim, so the buyer e-mail, the carrier registration and the TRACKING_REGISTERED event —
 *    which callers fire on `first` only — happen once.
 *
 * Refused (closed / unpaid / closed meanwhile): the writer's own facts (`alwaysData`, e.g. AutoDS fields) are kept, and
 * the tracking number is stored only if the order has none (for a recall / return) — never the status, the dates or the
 * fulfilment status, and callers send no notification. They alert a person when goods left (`isShipEvent`).
 *
 * `db` is the Prisma client or a transaction client (`order.updateMany` is the only call).
 */

export type ShipmentSnapshot = {
  status: string
  paymentSettlementStatus: string
  shippedAt: Date | null
  trackingNumber: string | null
}

export type ShipmentWriteInput = {
  orderId: string
  snapshot: ShipmentSnapshot
  /** Partner says SHIPPED / DELIVERED (writes status + dates). False = an intermediate status (facts only). */
  isShipEvent: boolean
  /** Shipping facts written only while the order is open (fulfilment status, tracking, carrier, lock fields…). */
  facts: Prisma.OrderUpdateManyMutationInput
  /** The writer's own record of what the partner said (never a money signal) — written on every path, refusal included. */
  alwaysData?: Prisma.OrderUpdateManyMutationInput
  /** Written only by the statement that wins the first-shipment claim (e.g. AutoDS `autodsShippedEmailSentAt`). */
  firstShipmentData?: Prisma.OrderUpdateManyMutationInput
  /** Tracking kept on a refused order (only if it has none). */
  tracking?: { trackingNumber: string | null; trackingCarrier?: string | null }
  /**
   * Optional: "the order has not progressed past this event" as a DATABASE condition (e.g. for a SHIPPED event:
   * `{ fulfillmentStatus: { notIn: ["DELIVERED"] } }`). Added to every write; when it is what stops the write, the
   * outcome is `stale` (nothing written) — a late / out-of-order event decided in the statement
   * itself, not on the snapshot, so two events of different stages processed at once cannot move the order backwards.
   * A stale outcome writes nothing at all (see `notWritten`).
   */
  progressGuard?: Prisma.OrderWhereInput
  now?: Date
}

export type ShipmentWriteOutcome =
  | { kind: "shipped"; first: boolean }
  | {
      kind: "facts_recorded"
      first: boolean
      reason: "dispute_open" | "status_kept" | "not_ship_event" | "status_moved"
      /** Intermediate status only: THIS statement stored the order's first tracking number (claimed like `first`). */
      trackingFirst?: boolean
    }
  | { kind: "refused"; reason: "order_closed" | "order_unpaid" | "closed_meanwhile"; trackingKept: boolean }
  /** Only with `progressGuard`: the order is open but already further along — NOTHING written (not even `alwaysData`). */
  | { kind: "stale"; first: false }

type Db = {
  order: {
    updateMany(args: Prisma.OrderUpdateManyArgs): Promise<{ count: number }>
    /** Optional (the Prisma client and transaction clients have it): lets the stale probe be a pure read. */
    count?(args: { where: Prisma.OrderWhereInput }): Promise<number>
  }
}

async function refuse(
  db: Db,
  input: ShipmentWriteInput,
  reason: "order_closed" | "order_unpaid" | "closed_meanwhile",
): Promise<ShipmentWriteOutcome> {
  if (input.alwaysData && Object.keys(input.alwaysData).length > 0) {
    await db.order.updateMany({ where: { id: input.orderId }, data: input.alwaysData })
  }
  let trackingKept = false
  const tn = input.tracking?.trackingNumber?.trim()
  if (tn) {
    const kept = await db.order.updateMany({
      // Never replaces a number already there, never touches anything else.
      where: { id: input.orderId, trackingNumber: null },
      data: { trackingNumber: tn, ...(input.tracking?.trackingCarrier ? { trackingCarrier: input.tracking.trackingCarrier } : {}) },
    })
    trackingKept = kept.count > 0
  }
  return { kind: "refused", reason, trackingKept }
}

export async function writeOrderShipment(db: Db, input: ShipmentWriteInput): Promise<ShipmentWriteOutcome> {
  const { orderId, snapshot, isShipEvent } = input
  const now = input.now ?? new Date()
  const decision = transitionOrder(
    { status: snapshot.status, paymentSettlementStatus: snapshot.paymentSettlementStatus },
    { type: "shipped" },
  )
  if (decision.outcome === "refuse") {
    return refuse(db, input, decision.reason === "order_unpaid" ? "order_unpaid" : "order_closed")
  }
  const base = { ...input.facts, ...(input.alwaysData ?? {}) }
  const run = async (
    kind: "shipped_status" | "shipment_facts",
    data: Prisma.OrderUpdateManyMutationInput,
    firstOnly: boolean,
    claim: Prisma.OrderWhereInput = {},
  ) =>
    (
      await db.order.updateMany({
        // One statement: the machine's clause AND the first-shipment claim AND the writer's claim AND its progress guard.
        where: {
          AND: [
            whereOrderAccepts(kind, orderId),
            firstOnly ? { shippedAt: null } : {},
            claim,
            input.progressGuard ?? {},
          ],
        },
        data,
      })
    ).count > 0

  /**
   * Every write failed: closed meanwhile, or (with a progress guard) open but already further along → stale.
   * A stale event writes NOTHING — not even `alwaysData`: its facts are OLDER than what the order already holds, so
   * writing them would move the writer's own mirror columns backwards (AutoDS: `autodsStatus` DELIVERED → SHIPPED for
   * good in the admin panel; → PROCESSING puts the order back in the AutoDS poller; → FAILED shows a shipped order as
   * failed to ops). The probe is a read when the client offers `count`, else a no-op update of the same row.
   */
  const notWritten = async (): Promise<ShipmentWriteOutcome> => {
    if (input.progressGuard) {
      const where: Prisma.OrderWhereInput = { AND: [whereOrderAccepts("shipment_facts", orderId), { NOT: input.progressGuard }] }
      const progressed = db.order.count ? (await db.order.count({ where })) > 0 : (await db.order.updateMany({ where, data: { id: orderId } })).count > 0
      if (progressed) return { kind: "stale", first: false }
    }
    return refuse(db, input, "closed_meanwhile")
  }

  if (!isShipEvent) {
    // A tracking number arriving before the shipment (e.g. PROCESSING + number): the statement that stores the FIRST
    // number claims it, so a carrier registration triggered by it happens once even with concurrent deliveries.
    const tn = input.tracking?.trackingNumber?.trim()
    if (tn && snapshot.trackingNumber === null && "trackingNumber" in input.facts && (await run("shipment_facts", base, false, { trackingNumber: null }))) {
      return { kind: "facts_recorded", first: false, reason: "not_ship_event", trackingFirst: true }
    }
    if (await run("shipment_facts", base, false)) return { kind: "facts_recorded", first: false, reason: "not_ship_event", trackingFirst: false }
    return notWritten()
  }

  const firstData = { ...base, ...(input.firstShipmentData ?? {}), shippedAt: now, fulfilledAt: now }
  const againData = { ...base, fulfilledAt: now }
  const tryFirst = snapshot.shippedAt === null
  // The machine keeps "completed" and "disputed" (noop): only the facts are recorded then.
  const machineWantsShipped = decision.next.status.trim().toLowerCase() === "shipped"

  if (machineWantsShipped) {
    if (tryFirst && (await run("shipped_status", { ...firstData, status: "shipped" }, true))) return { kind: "shipped", first: true }
    if (await run("shipped_status", { ...againData, status: "shipped" }, false)) return { kind: "shipped", first: false }
  }
  const reason = !machineWantsShipped
    ? decision.outcome === "noop" && decision.reason === "dispute_open"
      ? "dispute_open"
      : "status_kept"
    : "status_moved"
  if (tryFirst && (await run("shipment_facts", firstData, true))) return { kind: "facts_recorded", first: true, reason }
  if (await run("shipment_facts", againData, false)) return { kind: "facts_recorded", first: false, reason }
  return notWritten()
}

/** Snapshot fields a caller must read before `writeOrderShipment`. */
export const SHIPMENT_SNAPSHOT_SELECT = {
  status: true,
  paymentSettlementStatus: true,
  shippedAt: true,
  trackingNumber: true,
} as const
