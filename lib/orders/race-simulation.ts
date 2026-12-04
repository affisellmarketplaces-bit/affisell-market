import type { Prisma } from "@prisma/client"

import { writeOrderShipment } from "@/lib/orders/guarded-shipment-write.server"
import { transitionOrder, type OrderEvent } from "@/lib/orders/order-state-machine"
import { auditJournal, type JournalEntry, type JournalFinding, type StatePair } from "@/lib/orders/transition-journal"
import { matchesWhere, type Row } from "@/lib/orders/where-eval"

/**
 * ORDER RACE SIMULATOR — local, deterministic (seeded), no database (step 3).
 *
 * The money simulator (#65) plays hostile histories of the MONEY (refunds, reversals, Légion). This one plays hostile
 * histories of the ORDER STATE: several writers act on the same order at the same time — duplicated shipment webhooks,
 * a refund, a cancellation, a dispute — and every database statement is interleaved in an order drawn from the seed.
 * The shipment writer is the REAL `writeOrderShipment` running against an in-memory table that evaluates the real
 * `where` clauses (`where-eval.ts`); money writers apply the machine on the state they really find (they are the
 * origin of the closed states, modelled correct). Mode `legacy` swaps in the pre-#68 shipment writer (decide on the
 * snapshot, unconditional write, "first" read from the snapshot) — the comparison is the point.
 *
 * Every actor leaves one journal entry with the REAL state before / after its state-changing statement, which
 * `auditJournal` then checks; the side effects (buyer e-mails) are counted. Same seed → same interleavings → same
 * journal → same findings, bit for bit.
 */

export type RaceMode = "guarded" | "legacy"

export type RaceSimOptions = {
  seed: number
  orders?: number
  mode?: RaceMode
  /** Money writers journal their transitions (step 5 target). false = they write invisibly (today). */
  journalMoneyWriters?: boolean
}

export type RaceSimResult = {
  seed: number
  mode: RaceMode
  journal: JournalEntry[]
  initial: Map<string, StatePair>
  final: Map<string, StatePair>
  emailsByOrder: Map<string, number>
  findings: JournalFinding[]
  /** Orders whose buyer got more than one "shipped" e-mail. */
  duplicateEmails: number
}

function rng(seed: number) {
  let s = seed >>> 0 || 1
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Deterministic interleaving: every statement waits for its turn; the driver releases one waiting statement at a time. */
class Scheduler {
  private waiting: Array<() => void> = []
  constructor(private readonly r: () => number) {}
  turn(): Promise<void> {
    return new Promise((resolve) => this.waiting.push(resolve))
  }
  async drive(running: Promise<unknown>): Promise<void> {
    let done = false
    void running.then(() => (done = true))
    for (let guard = 0; guard < 100_000; guard++) {
      await new Promise((r) => setImmediate(r))
      if (this.waiting.length === 0) {
        if (done) return
        continue
      }
      const i = Math.floor(this.r() * this.waiting.length)
      const [next] = this.waiting.splice(i, 1)
      next!()
    }
    throw new Error("race-simulation: scheduler did not converge")
  }
}

const pair = (row: Row): StatePair => ({
  status: String(row.status),
  paymentSettlementStatus: String(row.paymentSettlementStatus),
  shipped: row.shippedAt != null,
})
const samePair = (a: StatePair, b: StatePair) =>
  a.status === b.status && a.paymentSettlementStatus === b.paymentSettlementStatus && a.shipped === b.shipped

type Actor = { kind: "shipment"; delivery: number } | { kind: "refund_full" } | { kind: "cancelled" } | { kind: "dispute_opened" }

export async function simulateOrderRaces(opts: RaceSimOptions): Promise<RaceSimResult> {
  const r = rng(opts.seed)
  const mode = opts.mode ?? "guarded"
  const sched = new Scheduler(r)
  const rows: Row[] = []
  const initial = new Map<string, StatePair>()
  const journal: JournalEntry[] = []
  const emailsByOrder = new Map<string, number>()
  let seq = 0
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!

  const starts: StatePair[] = [
    { status: "paid", paymentSettlementStatus: "PAID" },
    { status: "paid", paymentSettlementStatus: "PAID" },
    { status: "preparing", paymentSettlementStatus: "PAID" },
    { status: "pending_payment", paymentSettlementStatus: "PENDING" },
    { status: "refunded", paymentSettlementStatus: "PAID" },
  ]
  const plans: Array<{ id: string; actors: Actor[] }> = []
  for (let i = 0; i < (opts.orders ?? 40); i++) {
    const id = `ord_${i}`
    const s = pick(starts)
    rows.push({ id, ...s, shippedAt: null, trackingNumber: null, fulfillmentStatus: "ORDERED", fulfilledAt: null })
    initial.set(id, { ...s, shipped: false })
    const actors: Actor[] = []
    const deliveries = 1 + Math.floor(r() * 3)
    for (let d = 0; d < deliveries; d++) actors.push({ kind: "shipment", delivery: d })
    if (r() < 0.45) actors.push({ kind: "refund_full" })
    if (r() < 0.3) actors.push({ kind: "cancelled" })
    if (r() < 0.3) actors.push({ kind: "dispute_opened" })
    plans.push({ id, actors })
  }
  const rowOf = (id: string) => rows.find((x) => x.id === id)!

  /** A db facade per actor: each statement waits for its turn, and the actor's state change is recorded exactly. */
  function facade(record: { before?: StatePair; after?: StatePair }) {
    return {
      order: {
        async updateMany(args: Prisma.OrderUpdateManyArgs): Promise<{ count: number }> {
          await sched.turn()
          let count = 0
          for (const row of rows) {
            if (!matchesWhere(row, (args.where ?? {}) as Record<string, unknown>)) continue
            const before = pair(row)
            Object.assign(row, args.data)
            const after = pair(row)
            if (!samePair(before, after)) {
              record.before ??= before
              record.after = after
            }
            record.after ??= after
            if (!record.before) record.before = before
            count += 1
          }
          return { count }
        },
      },
    }
  }
  const read = async (id: string) => {
    await sched.turn()
    return { ...rowOf(id) }
  }

  async function runActor(orderId: string, actor: Actor): Promise<void> {
    const rec: { before?: StatePair; after?: StatePair } = {}
    const db = facade(rec)
    const snap = await read(orderId)
    let event: OrderEvent
    let eventKey: string
    let writer: string
    let outcome: JournalEntry["outcome"] = "noop"
    let reason: string | undefined

    if (actor.kind === "shipment") {
      event = { type: "shipped" }
      eventKey = `partner-shipped:${orderId}` // every delivery is the SAME webhook event
      writer = mode === "guarded" ? "writeOrderShipment" : "legacy-shipment-webhook"
      if (mode === "guarded") {
        const out = await writeOrderShipment(db, {
          orderId,
          snapshot: { status: String(snap.status), paymentSettlementStatus: String(snap.paymentSettlementStatus), shippedAt: (snap.shippedAt as Date | null) ?? null, trackingNumber: (snap.trackingNumber as string | null) ?? null },
          isShipEvent: true,
          facts: { fulfillmentStatus: "SHIPPED", trackingNumber: "TRK" },
          tracking: { trackingNumber: "TRK" },
          now: new Date(Date.UTC(2026, 11, 1, 12, 0, actor.delivery)),
        })
        if (out.kind === "shipped" || out.kind === "facts_recorded") {
          if (out.first) emailsByOrder.set(orderId, (emailsByOrder.get(orderId) ?? 0) + 1)
          outcome = out.kind === "shipped" ? "write" : "noop"
          reason = out.kind === "facts_recorded" ? out.reason : undefined
        } else if (out.kind === "stale") {
          outcome = "noop"
          reason = "stale"
        } else {
          outcome = "refuse"
          reason = out.reason
        }
      } else {
        // Pre-#68 writer: no money check, "first" read from the snapshot, unconditional write.
        const shippedNow = !snap.shippedAt
        await db.order.updateMany({ where: { id: orderId }, data: { status: "shipped", shippedAt: (snap.shippedAt as Date | null) ?? new Date(0), fulfillmentStatus: "SHIPPED", trackingNumber: "TRK" } })
        if (shippedNow) emailsByOrder.set(orderId, (emailsByOrder.get(orderId) ?? 0) + 1)
        outcome = "write"
      }
    } else {
      // Money writers (origin of closed / disputed states): the machine applied on the state they really find.
      event =
        actor.kind === "refund_full"
          ? { type: "refund_full", clawbackComplete: true }
          : actor.kind === "cancelled"
            ? { type: "cancelled" }
            : { type: "dispute_opened" }
      eventKey = `${actor.kind}:${orderId}`
      writer = actor.kind === "refund_full" ? "stripe-charge-refunded" : actor.kind === "cancelled" ? "order-cancel" : "stripe-dispute"
      await sched.turn()
      const row = rowOf(orderId)
      const t = transitionOrder(pair(row), event)
      const before = pair(row)
      if (t.outcome === "write") Object.assign(row, { status: t.next.status, paymentSettlementStatus: t.next.paymentSettlementStatus })
      rec.before = before
      rec.after = pair(row)
      outcome = t.outcome
      reason = t.outcome === "write" ? undefined : t.reason
      // Not journaled (today, default): the audit must see these writes as invisible transitions.
      if (!opts.journalMoneyWriters) return
    }
    const fallback = pair(rowOf(orderId))
    journal.push({
      seq: ++seq,
      orderId,
      writer,
      eventKey,
      event,
      before: rec.before ?? fallback,
      after: rec.after ?? fallback,
      outcome,
      ...(reason ? { reason } : {}),
    })
  }

  const all = Promise.all(plans.flatMap((p) => p.actors.map((a) => runActor(p.id, a))))
  await sched.drive(all)
  await all

  const final = new Map(rows.map((row) => [String(row.id), pair(row)]))
  const findings = auditJournal(journal, { initial, final })
  const duplicateEmails = [...emailsByOrder.values()].filter((n) => n > 1).length
  return { seed: opts.seed, mode, journal, initial, final, emailsByOrder, findings, duplicateEmails }
}

/** Counts per finding kind and severity — the line a CI job or a script prints. */
export function summarizeRaceFindings(findings: readonly JournalFinding[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const f of findings) out[`${f.severity}:${f.kind}`] = (out[`${f.severity}:${f.kind}`] ?? 0) + 1
  return Object.fromEntries(Object.entries(out).sort())
}
