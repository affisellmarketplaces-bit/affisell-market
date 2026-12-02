/**
 * CONTRACT for session A's step 5 — `recordTransitionInTx(tx, …)` — and how it meets the outbox. Types + pure helpers
 * ONLY: no table, no migration, no writer here. Session A owns the journal (its table, its migration, its writers);
 * session B owns the outbox (lib/reliability/*). This file fixes the seam between the two so they can be built in
 * parallel without a second event system. Full text: claude/contrat-outbox-inbox-session-b.md §6.
 *
 *   await prisma.$transaction(async (tx) => {
 *     const w = await writeOrderShipment(tx, …)                 // A's guarded write (conditional updateMany)
 *     if (w.kind !== "shipped") return
 *     const t = await recordTransitionInTx(tx, {                // A: SAME transaction, THROWS on failure
 *       orderId, event: "shipment_recorded", fromState, toState, reason: "autods_webhook", source: { … },
 *     })
 *     for (const effect of effectsOf(t)) await enqueueOutboxInTx(tx, outboxEntryFor(t, effect))   // B
 *   })
 *
 * Guarantees the pair gives (and what it does not):
 *   - ATOMIC: business write + journal row + outbox rows commit or roll back TOGETHER (one transaction). A crash
 *     after the commit loses nothing: the outbox drain delivers later (proven: test-inbox-outbox.ts "crash after the
 *     business commit").
 *   - IDEMPOTENT: the journal key is deterministic (`transition:{orderId}:{event}:{fromStateKey}`); replaying the same
 *     transition from the same state records nothing new and enqueues nothing new (outbox `dedupeKey` derives from
 *     the journal key). A transition from ANOTHER state is a new fact, with a new key.
 *   - ORDERED per order: every outbox row of a transition carries `aggregateKey = order:{orderId}`; the outbox delivers
 *     one order's effects in creation order.
 *   - NOT exactly-once delivery: at-least-once + the outbox id as the provider's idempotency key (see the outbox).
 */

/** What A records. `fromState` / `toState` are the machine's states (status + settlement), as A defines them. */
export type TransitionInput = {
  orderId: string
  /** The machine event (e.g. `shipment_recorded`, `refund_succeeded`). Lowercase snake_case, ≤ 60 chars. */
  event: string
  fromState: { status: string; settlement: string }
  toState: { status: string; settlement: string }
  /** Why: a short code (`autods_webhook`, `ops_manual`, `stripe_charge_refunded`) — never free text with personal data. */
  reason: string
  /** Where it came from: provider + its event id when there is one (for the reconciliation join). */
  source?: { provider: string; eventId?: string | null }
}

export type RecordedTransition = {
  /** `transition:{orderId}:{event}:{fromStateKey}` — stable, the idempotency key. */
  key: string
  orderId: string
  event: string
  /** true = this call recorded it; false = the same key already existed (replay) — NOTHING must be enqueued again. */
  created: boolean
}

/**
 * A's function, as B expects it. Contract:
 *  - runs on the CALLER's transaction client (never opens its own), so a rollback removes the journal row too;
 *  - THROWS on any failure (unlike `recordEvents`, which never throws): a business write without its journal row must
 *    not commit — the caller's transaction rolls back;
 *  - returns `created: false` on a replay (unique key), without throwing.
 */
export type RecordTransitionInTx = (tx: unknown, input: TransitionInput) => Promise<RecordedTransition>

/** Machine state as part of a key: lower-case status + upper-case settlement, so "Paid"/"paid" are one state. */
export function stateKey(s: { status: string; settlement: string }): string {
  return `${s.status.trim().toLowerCase()}|${s.settlement.trim().toUpperCase()}`
}

export function transitionKey(input: Pick<TransitionInput, "orderId" | "event" | "fromState">): string {
  return `transition:${input.orderId}:${input.event}:${stateKey(input.fromState)}`
}

/** One external effect of a transition (e-mail, carrier registration, partner call…). */
export type TransitionEffect = { kind: string; payload: Record<string, unknown>; templateVersion?: string; notAfter?: Date }

/**
 * The outbox entry for one effect of a recorded transition. `dedupeKey` = journal key + effect kind, so a replayed
 * transition can never enqueue its effects twice even if `created` were ignored; `aggregateKey` = the order, so one
 * order's effects are delivered in order. Payload: ids and frozen facts only (personal data is re-read at send time).
 */
export function outboxEntryFor(t: RecordedTransition, effect: TransitionEffect) {
  return {
    kind: effect.kind,
    dedupeKey: `${t.key}:${effect.kind}`,
    aggregateKey: `order:${t.orderId}`,
    payload: { orderId: t.orderId, transitionKey: t.key, ...effect.payload },
    templateVersion: effect.templateVersion ?? null,
    notAfter: effect.notAfter ?? null,
  }
}

/** Errors A's implementation should throw (names, so callers and the inbox can store a short code). */
export const TRANSITION_ERRORS = {
  /** The journal table is missing (migration not applied): the business write must NOT commit without its journal. */
  schemaMissing: "TransitionJournalSchemaMissing",
  /** The input breaks the contract (unknown event, empty ids, reason with spaces…): a programming error. */
  invalidInput: "TransitionJournalInvalidInput",
} as const
