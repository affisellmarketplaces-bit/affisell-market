import type { OrderEvent } from "@/lib/orders/order-state-machine"
import { transitionOrder } from "@/lib/orders/order-state-machine"
import type { JournalEntry, StatePair } from "@/lib/orders/transition-journal"

/**
 * PROTOTYPE (innovation 1 — transactional transition journal; no table, no migration, nothing wired).
 *
 * Wraps ONE guarded write: reads the order state in the SAME transaction client before and after the write and emits
 * a `JournalEntry` whose outcome is what the DATABASE did (not what the snapshot predicted), keyed deterministically
 * with session B's step-5 contract key (`claude/contrat-outbox-inbox-session-b.md` §5):
 * `transition:{orderId}:{event}:{status}|{SETTLEMENT}` of the state BEFORE — the same event on the same state is one
 * record (a replay returns `created: false`, no effect), and its Outbox effects derive `{key}:{kind}` from it. The source
 * delivery id (`eventKey`) is kept on the entry for traceability, never used as the key. The sink receives the
 * entry inside the transaction: with a real table (step 5) a failed journal write rolls the business write back —
 * "no state change without its record". Today the sink is in-memory (tests, simulation lab).
 */

export type TransitionSink = { append(entry: JournalEntry & { recordId: string }): Promise<{ created: boolean }> }

/** Session B's contract key (§5): event + state BEFORE. */
export function transitionKey(orderId: string, event: OrderEvent, before: StatePair): string {
  return `transition:${orderId}:${event.type}:${before.status.trim().toLowerCase()}|${before.paymentSettlementStatus.trim().toUpperCase()}`
}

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
): Promise<{ result: T; entry: JournalEntry & { recordId: string }; created: boolean }> {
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
    recordId: transitionKey(input.orderId, input.event, before),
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
  const { created } = await sink.append(entry)
  return { result, entry, created }
}

/** In-memory sink with the uniqueness the real table will enforce (key unique; replay = created:false, no effect). */
export function memoryTransitionSink() {
  const rows = new Map<string, JournalEntry & { recordId: string }>()
  return {
    rows,
    async append(entry: JournalEntry & { recordId: string }) {
      if (rows.has(entry.recordId)) return { created: false }
      rows.set(entry.recordId, entry)
      return { created: true }
    },
  }
}
