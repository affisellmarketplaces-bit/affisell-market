import type { OrderEvent } from "@/lib/orders/order-state-machine"
import { transitionOrder } from "@/lib/orders/order-state-machine"
import type { JournalEntry, StatePair } from "@/lib/orders/transition-journal"

/**
 * PROTOTYPE (innovation 1 — transactional transition journal; no table, no migration, nothing wired).
 *
 * Wraps ONE guarded write: reads the order state in the SAME transaction client before and after the write and emits
 * a `JournalEntry` whose outcome is what the DATABASE did (not what the snapshot predicted), keyed deterministically
 * (`transition:<orderId>:<eventKey>`) so a redelivered event can never produce a second record. The sink receives the
 * entry inside the transaction: with a real table (step 5) a failed journal write rolls the business write back —
 * "no state change without its record". Today the sink is in-memory (tests, simulation lab).
 */

export type TransitionSink = { append(entry: JournalEntry & { recordId: string }): Promise<void> }

type ReadDb = {
  order: {
    findUnique(args: { where: { id: string }; select: { status: true; paymentSettlementStatus: true; shippedAt: true } }): Promise<{
      status: string
      paymentSettlementStatus: string
      shippedAt: Date | null
    } | null>
  }
}

const pair = (r: { status: string; paymentSettlementStatus: string; shippedAt: Date | null }): StatePair => ({
  status: r.status,
  paymentSettlementStatus: r.paymentSettlementStatus,
  shipped: r.shippedAt !== null,
})

export async function recordGuardedTransition<T>(
  db: ReadDb,
  sink: TransitionSink,
  input: { orderId: string; writer: string; eventKey: string; event: OrderEvent; seq: number },
  write: () => Promise<T>,
): Promise<{ result: T; entry: JournalEntry & { recordId: string } }> {
  const select = { status: true, paymentSettlementStatus: true, shippedAt: true } as const
  const beforeRow = await db.order.findUnique({ where: { id: input.orderId }, select })
  if (!beforeRow) throw new Error(`transition-recorder: order ${input.orderId} not found`)
  const result = await write()
  const afterRow = await db.order.findUnique({ where: { id: input.orderId }, select })
  if (!afterRow) throw new Error(`transition-recorder: order ${input.orderId} vanished`)
  const before = pair(beforeRow)
  const after = pair(afterRow)
  const changed = before.status !== after.status || before.paymentSettlementStatus !== after.paymentSettlementStatus || before.shipped !== after.shipped
  const predicted = transitionOrder(before, input.event)
  const entry = {
    recordId: `transition:${input.orderId}:${input.eventKey}`,
    seq: input.seq,
    orderId: input.orderId,
    writer: input.writer,
    eventKey: input.eventKey,
    event: input.event,
    before,
    after,
    outcome: changed ? ("write" as const) : predicted.outcome === "refuse" ? ("refuse" as const) : ("noop" as const),
    ...(predicted.outcome !== "write" ? { reason: predicted.reason } : {}),
  }
  await sink.append(entry)
  return { result, entry }
}

/** In-memory sink with the uniqueness the real table will enforce (recordId primary key). */
export function memoryTransitionSink() {
  const rows = new Map<string, JournalEntry & { recordId: string }>()
  return {
    rows,
    async append(entry: JournalEntry & { recordId: string }) {
      if (rows.has(entry.recordId)) throw new Error(`duplicate transition record ${entry.recordId}`)
      rows.set(entry.recordId, entry)
    },
  }
}
