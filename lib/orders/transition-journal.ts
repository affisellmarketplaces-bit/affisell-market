import { isClosed, isUnpaid, transitionOrder, type OrderEvent } from "@/lib/orders/order-state-machine"

/**
 * TRANSITION JOURNAL AUDIT — pure, deterministic, no persistence (step 3).
 *
 * `replayJournal` (#70) answers "does this history follow the machine?". The audit answers the operational questions
 * behind it, each as a typed finding with a severity and a one-line explanation:
 *
 *   refused                  the machine refused an event (e.g. "shipped" on a closed order: goods may have left);
 *   invisible_transition     the order changed between two recorded entries — a writer that does not journal;
 *   event_state_divergence   an entry's recorded result is not what the machine gives for its event on its real
 *                            starting state (a writer that bypasses or contradicts the machine);
 *   financial_incoherence    a fulfilment event changed the settlement (G4), or the settlement went back from a refund
 *                            state (G3), or the order state contradicts the money (see `checkMoneyStateCoherence`);
 *   incomplete_history       the journal does not start at the known initial state or does not end at the known
 *                            final state (writes before / after the recorded window);
 *   duplicate_event          the same source event (eventKey) changed the order more than once (`duplicate_absorbed`
 *                            when the repeat was a harmless no-op);
 *   impossible_regression    a closed order re-opened (G1), a never-paid order looked shipped (G2), a status went back
 *                            from shipped / completed to paid — across recorded AND invisible steps.
 *
 * Entries carry the REAL state just before and just after the statement that applied the event (exact in the race
 * simulator; in production the journal of step 5 must capture it in the same transaction — see the doc). Ordering is
 * `seq` (a per-journal counter), never wall-clock time: the audit is reproducible bit for bit.
 */

export type StatePair = {
  status: string
  paymentSettlementStatus: string
  /** Shipping facts recorded (`shippedAt` set). Optional: compared only to detect goods recorded on a closed order. */
  shipped?: boolean
}

export type JournalEntry = {
  seq: number
  orderId: string
  /** Writer that applied it (route, cron, webhook…). */
  writer: string
  /** Idempotency key of the triggering source event (webhook delivery id, Stripe event id, job id…). */
  eventKey: string
  event: OrderEvent
  before: StatePair
  after: StatePair
  outcome: "write" | "noop" | "refuse"
  reason?: string
}

export type FindingKind =
  | "refused"
  | "invisible_transition"
  | "event_state_divergence"
  | "financial_incoherence"
  | "incomplete_history"
  | "duplicate_event"
  | "duplicate_absorbed"
  | "impossible_regression"

export type JournalFinding = {
  kind: FindingKind
  severity: "info" | "warning" | "critical"
  orderId: string
  seq: number | null
  explanation: string
}

const norm = (s: StatePair): StatePair => ({
  status: s.status.trim().toLowerCase(),
  paymentSettlementStatus: s.paymentSettlementStatus.trim().toUpperCase(),
})
const same = (a: StatePair, b: StatePair) => {
  const x = norm(a)
  const y = norm(b)
  return x.status === y.status && x.paymentSettlementStatus === y.paymentSettlementStatus
}
const show = (s: StatePair) => `${s.status || "∅"}/${s.paymentSettlementStatus || "∅"}`

const FULFILMENT_EVENTS = new Set(["fulfilment_started", "shipped", "delivered", "delivery_confirmed"])
const REFUND_SETTLEMENTS = new Set(["PARTIALLY_REFUNDED", "REFUNDED", "REFUND_PENDING_CLAWBACK"])
const PAID_SETTLEMENTS = new Set(["PAID", "SETTLED"])
const SHIPPED_OR_LATER = new Set(["shipped", "delivered", "completed"])
const PRE_SHIPMENT = new Set(["", "pending", "pending_payment", "awaiting_payment", "payment_failed", "paid", "preparing"])

/** Findings about ONE step a → b (recorded or invisible), independent of the event that caused it. */
function stepFindings(orderId: string, seq: number | null, a: StatePair, b: StatePair, how: string): JournalFinding[] {
  const out: JournalFinding[] = []
  const x = norm(a)
  const y = norm(b)
  if (isClosed(a) && !isClosed(b)) {
    out.push({ kind: "impossible_regression", severity: "critical", orderId, seq, explanation: `${how}: closed order re-opened (${show(a)} → ${show(b)})` })
  }
  if (isUnpaid(a) && SHIPPED_OR_LATER.has(y.status) && !isClosed(b)) {
    out.push({ kind: "impossible_regression", severity: "critical", orderId, seq, explanation: `${how}: never-paid order became ${y.status}` })
  }
  if (SHIPPED_OR_LATER.has(x.status) && PRE_SHIPMENT.has(y.status) && !isClosed(b)) {
    out.push({ kind: "impossible_regression", severity: "critical", orderId, seq, explanation: `${how}: status went back ${x.status} → ${y.status || "∅"}` })
  }
  if (isClosed(a) && a.shipped === false && b.shipped === true) {
    out.push({ kind: "financial_incoherence", severity: "critical", orderId, seq, explanation: `${how}: shipping recorded on an order already closed (${show(a)}) — refund AND goods` })
  }
  if (REFUND_SETTLEMENTS.has(x.paymentSettlementStatus) && PAID_SETTLEMENTS.has(y.paymentSettlementStatus)) {
    out.push({ kind: "financial_incoherence", severity: "critical", orderId, seq, explanation: `${how}: settlement went back from ${x.paymentSettlementStatus} to ${y.paymentSettlementStatus}` })
  }
  return out
}

export type AuditOptions = {
  /** Known state of each order before the window (e.g. read at the start of a simulation). */
  initial?: ReadonlyMap<string, StatePair>
  /** Known state of each order after the window (e.g. the database at the end). */
  final?: ReadonlyMap<string, StatePair>
}

export function auditJournal(entries: ReadonlyArray<JournalEntry>, opts: AuditOptions = {}): JournalFinding[] {
  const findings: JournalFinding[] = []
  const byOrder = new Map<string, JournalEntry[]>()
  for (const e of entries) byOrder.set(e.orderId, [...(byOrder.get(e.orderId) ?? []), e])
  const orderIds = [...new Set([...byOrder.keys(), ...(opts.final?.keys() ?? [])])].sort()

  for (const orderId of orderIds) {
    const list = [...(byOrder.get(orderId) ?? [])].sort((p, q) => p.seq - q.seq)
    let prev: StatePair | undefined = opts.initial?.get(orderId)
    const changedByKey = new Map<string, number>()

    for (const e of list) {
      // 1. Invisible transition: someone wrote between the previous recorded state and this entry's real start.
      if (prev && !same(prev, e.before)) {
        findings.push({
          kind: list[0] === e && opts.initial ? "incomplete_history" : "invisible_transition",
          severity: "warning",
          orderId,
          seq: e.seq,
          explanation: `unrecorded write before #${e.seq} (${e.writer}): ${show(prev)} → ${show(e.before)}`,
        })
        findings.push(...stepFindings(orderId, e.seq, prev, e.before, "unrecorded write"))
      }

      // 2. Machine verdict on the REAL starting state.
      const t = transitionOrder({ ...e.before }, e.event)
      const changed = !same(e.before, e.after)
      if (t.outcome === "refuse") {
        const goodsLeft = (e.event.type === "shipped" || e.event.type === "delivered") && t.reason === "order_closed"
        findings.push({
          kind: "refused",
          severity: goodsLeft || t.requiresHuman ? "warning" : "info",
          orderId,
          seq: e.seq,
          explanation: `${e.event.type} refused on ${show(e.before)} (${t.reason})${goodsLeft ? " — goods may have left: recall or recover" : ""}`,
        })
        if (changed) {
          findings.push({ kind: "event_state_divergence", severity: "critical", orderId, seq: e.seq, explanation: `${e.writer} applied a refused ${e.event.type}: ${show(e.before)} → ${show(e.after)}` })
        }
      } else if (!same(t.next, e.after)) {
        findings.push({
          kind: "event_state_divergence",
          severity: "critical",
          orderId,
          seq: e.seq,
          explanation: `${e.writer}: ${e.event.type} on ${show(e.before)} gave ${show(e.after)}, the machine says ${show(t.next)}`,
        })
      }
      if (FULFILMENT_EVENTS.has(e.event.type) && norm(e.before).paymentSettlementStatus !== norm(e.after).paymentSettlementStatus) {
        findings.push({ kind: "financial_incoherence", severity: "critical", orderId, seq: e.seq, explanation: `${e.event.type} changed the settlement (${show(e.before)} → ${show(e.after)})` })
      }
      findings.push(...stepFindings(orderId, e.seq, e.before, e.after, `#${e.seq} ${e.writer} ${e.event.type}`))

      // 3. Duplicates: one source event may change an order once.
      if (changed) changedByKey.set(e.eventKey, (changedByKey.get(e.eventKey) ?? 0) + 1)
      else if (list.some((o) => o !== e && o.eventKey === e.eventKey && o.seq < e.seq)) {
        findings.push({ kind: "duplicate_absorbed", severity: "info", orderId, seq: e.seq, explanation: `repeat of ${e.eventKey} changed nothing` })
      }
      prev = e.after
    }

    for (const [key, n] of [...changedByKey.entries()].sort()) {
      if (n > 1) findings.push({ kind: "duplicate_event", severity: "critical", orderId, seq: null, explanation: `${key} changed the order ${n} times` })
    }

    const fin = opts.final?.get(orderId)
    if (fin && prev && !same(prev, fin)) {
      findings.push({ kind: "incomplete_history", severity: "warning", orderId, seq: null, explanation: `unrecorded write after the last entry: ${show(prev)} → ${show(fin)}` })
      findings.push(...stepFindings(orderId, null, prev, fin, "unrecorded write after the journal"))
    }
  }
  return findings
}

/** One readable line per recorded step, plus the audit's findings for the order — "why is this order in this state?". */
export function explainOrder(entries: ReadonlyArray<JournalEntry>, orderId: string, opts: AuditOptions = {}): string[] {
  const list = entries.filter((e) => e.orderId === orderId).sort((p, q) => p.seq - q.seq)
  const lines = list.map(
    (e) =>
      `#${e.seq} ${e.writer} · ${e.event.type} (${e.eventKey}) · ${show(e.before)} → ${show(e.after)} · ${e.outcome}${e.reason ? ` (${e.reason})` : ""}`,
  )
  const sub = new Map([...(opts.initial ?? new Map())].filter(([k]) => k === orderId))
  const fin = new Map([...(opts.final ?? new Map())].filter(([k]) => k === orderId))
  for (const f of auditJournal(list, { initial: sub, final: fin })) lines.push(`  ⚠ ${f.severity} ${f.kind}: ${f.explanation}`)
  return lines
}

/**
 * Financial coherence between an order's FINAL state and its money (as the money simulator #65 or the ledger sees it).
 * Pure; the join is by order id. Returns the contradictions, each one a finding.
 */
export function checkMoneyStateCoherence(
  orderId: string,
  state: StatePair,
  money: { totalCents: number; refundedCents: number; transfersOutCents: number; clawbackPending: boolean },
): JournalFinding[] {
  const out: JournalFinding[] = []
  const s = norm(state)
  const f = (explanation: string, severity: JournalFinding["severity"] = "critical") =>
    out.push({ kind: "financial_incoherence", severity, orderId, seq: null, explanation })
  if (money.refundedCents >= money.totalCents && money.totalCents > 0 && !isClosed(state)) {
    f(`fully refunded (${money.refundedCents}/${money.totalCents}) but the order is open (${show(state)}): its payouts can still be released`)
  }
  if (money.refundedCents > 0 && money.refundedCents < money.totalCents && PAID_SETTLEMENTS.has(s.paymentSettlementStatus)) {
    f(`partially refunded but settlement says ${s.paymentSettlementStatus}`, "warning")
  }
  if (money.clawbackPending && s.paymentSettlementStatus !== "REFUND_PENDING_CLAWBACK" && s.paymentSettlementStatus !== "REFUNDED") {
    f(`clawback pending but settlement says ${s.paymentSettlementStatus || "∅"}`, "warning")
  }
  if (isUnpaid(state) && money.transfersOutCents > 0) f(`never paid but ${money.transfersOutCents} cents were transferred out`)
  if (money.refundedCents === 0 && isClosed(state) && s.paymentSettlementStatus === "REFUNDED") {
    f(`settlement REFUNDED but no refund recorded`, "warning")
  }
  return out
}
