/**
 * RECONCILER of `uncertain` supplier purchases — PROTOTYPE (not wired to any cron, no migration). Session B, after
 * A's cross-review of #76 (§5). Pure decision + SQL + a runner with an injected supplier lookup.
 *
 * An `uncertain` claim means: we do not know whether the supplier created (and charged) the order. It is NEVER
 * re-claimed automatically (guard.server.ts). This module finds out, by asking the supplier with OUR stable key:
 *
 *   lookup(our key) → found (supplier order id) · absent · error
 *     found  → claim `placed` with the supplier id (proof the order exists). The caller then attaches the id to the
 *              order and, if the order is CLOSED meanwhile (refund / cancel / dispute), raises "cancel at the supplier".
 *     absent → first absence is only NOTED (`reconcile:absent_1@<t>`); a supplier's search can lag behind its create.
 *              A SECOND absence at least `minAbsentGapMs` later → `reconcile:confirmed_absent@<t>`. The claim STAYS
 *              `uncertain` (not re-claimable): turning it into `rejected` — i.e. allowing a new purchase — is a human
 *              decision (resolver) or an explicit future policy, never this module.
 *     error  → nothing changes (no data ≠ no order).
 *   An `uncertain` claim older than `alertAfterMs` (2 h) is listed for ops, whatever the lookup says.
 *
 * Concurrency / idempotency: every write is a compare-and-set on (`id`, `status = 'uncertain'`, the exact `error` text
 * that was read). Two reconcilers on the same claim → one wins, the other matches no row. Re-running after a conclusion
 * changes nothing. `claimed` (in flight), `placed`, `rejected` claims are never touched.
 *
 * States live in the `error` text (prefix `reconcile:`) so no column is needed now; a real column belongs with A's
 * persisted transition journal (step 5).
 */
import { dbTimestampToDate } from "@/lib/db-timestamp"

export type UncertainClaim = { id: string; channel: string; error: string | null; updatedAt: Date }

export type SupplierLookup =
  | { kind: "found"; supplierOrderId: string }
  | { kind: "absent" }
  | { kind: "error"; detail: string }

/**
 * What a future supplier adapter must provide (NOT implemented for any supplier yet — no network call in this module).
 * AutoDS: to be confirmed with AutoDS that an order can be searched by our `sell_site_order_id`.
 *
 * Guarantees required FROM THE SUPPLIER before an absence may ever lead to a new purchase (`confirmed_absent` →
 * `rejected` by a human today; any automatic policy needs all four):
 *   1. search by OUR key is exact (no fuzzy match) and covers every order created with that key, whatever its state
 *      (cancelled / failed orders included);
 *   2. a documented maximum lag between create and searchability (our `minAbsentGapMs` must exceed it);
 *   3. create is idempotent on OUR key (a resend with the same key returns the existing order, never a second one);
 *   4. distinct answers for "not found" and "error / unauthorised / rate-limited" (an error must never read as absent).
 */
/**
 * W7 — what we may have SENT to the supplier for one claim. The claim key (`order:<Order.id>`) is NOT always the
 * supplier reference: AutoDS receives `Order.id` (`sell_site_order_id`), the batch engine sends `afb-<batchId>-<SFO.id>`
 * (CJ `orderNumber`) and a line retried in a later batch was sent under ANOTHER reference. So the lookup gets every
 * candidate, and absence is concluded only when the supplier has none of them.
 */
export type LookupTarget = {
  claimId: string
  /** null for a non-`order:` key (blind / china): those adapters derive their own reference from claimId. */
  orderId: string | null
  /** Every reference that may have been sent, sorted, de-duplicated: the order id + one `afb-…` per batch job. */
  sentReferences: string[]
}

export interface SupplierOrderLookupAdapter {
  readonly channel: string
  /** Must search EVERY `target.sentReferences` entry (or use `combineLookups`). Must not throw for "absent". */
  lookupByOurKey(target: LookupTarget): Promise<SupplierLookup>
  /** True only when the supplier guarantees (3): a resend with the same key cannot create a second order. */
  readonly createIsIdempotentOnOurKey: boolean
}

export type ReconcileDecision =
  | { action: "mark_found"; supplierOrderId: string }
  | { action: "note_first_absence"; at: Date }
  | { action: "confirm_absence"; at: Date }
  | { action: "wait"; reason: "absence_gap_not_elapsed" | "lookup_error" | "already_confirmed_absent" | "too_recent" }

const FIRST_ABSENT = /^reconcile:absent_1@(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/
const CONFIRMED_ABSENT = /^reconcile:confirmed_absent@/

export function reconcileStateOf(error: string | null): "unchecked" | "absent_once" | "confirmed_absent" {
  const e = error ?? ""
  if (CONFIRMED_ABSENT.test(e)) return "confirmed_absent"
  if (FIRST_ABSENT.test(e)) return "absent_once"
  return "unchecked"
}

export function decideReconcileStep(args: {
  claim: UncertainClaim
  lookup: SupplierLookup
  now: Date
  /** A supplier is asked only once the claim has been uncertain this long (its search index may lag). */
  minAgeMs: number
  /** Two absences must be at least this far apart before absence is concluded. */
  minAbsentGapMs: number
}): ReconcileDecision {
  const { claim, lookup, now } = args
  if (now.getTime() - claim.updatedAt.getTime() < args.minAgeMs && reconcileStateOf(claim.error) === "unchecked")
    return { action: "wait", reason: "too_recent" }
  if (lookup.kind === "error") return { action: "wait", reason: "lookup_error" }
  if (lookup.kind === "found") {
    const id = lookup.supplierOrderId.trim()
    return id ? { action: "mark_found", supplierOrderId: id } : { action: "wait", reason: "lookup_error" }
  }
  const state = reconcileStateOf(claim.error)
  if (state === "confirmed_absent") return { action: "wait", reason: "already_confirmed_absent" }
  if (state === "unchecked") return { action: "note_first_absence", at: now }
  const first = new Date(FIRST_ABSENT.exec(claim.error ?? "")![1]!)
  if (!(now.getTime() - first.getTime() >= args.minAbsentGapMs)) return { action: "wait", reason: "absence_gap_not_elapsed" }
  return { action: "confirm_absence", at: now }
}

export function needsOpsAlert(claim: UncertainClaim, now: Date, alertAfterMs: number): boolean {
  return now.getTime() - claim.updatedAt.getTime() >= alertAfterMs
}

/**
 * One answer per candidate reference → one verdict. Any error → error (an unanswered candidate may be the real order);
 * two DIFFERENT supplier ids → error (two orders exist: a human decides, the claim is never marked from a guess);
 * one id (possibly found under several references) → found; absent only when EVERY candidate is absent.
 */
export function combineLookups(answers: readonly SupplierLookup[]): SupplierLookup {
  if (answers.length === 0) return { kind: "error", detail: "no_reference_to_search" }
  const err = answers.find((a) => a.kind === "error")
  if (err) return err
  const ids = [...new Set(answers.flatMap((a) => (a.kind === "found" ? [a.supplierOrderId.trim()] : [])))]
  if (ids.length > 1) return { kind: "error", detail: `several_supplier_orders:${ids.sort().join(",")}` }
  if (ids.length === 1) return { kind: "found", supplierOrderId: ids[0]! }
  return { kind: "absent" }
}

/** Compare-and-set statements: $1 id, $2 the exact error text read ('' for NULL). */
export const RECONCILE_SQL = {
  listUncertain: `SELECT "id", "channel", "error", "updatedAt" FROM "SupplierPurchaseClaim"
WHERE "status" = 'uncertain' AND "channel" = $1 ORDER BY "updatedAt" LIMIT $2`,
  markFound: `UPDATE "SupplierPurchaseClaim" SET "status" = 'placed', "supplierOrderId" = $3,
  "error" = 'reconciled_found: ' || coalesce("error", ''), "updatedAt" = now()
WHERE "id" = $1 AND "status" = 'uncertain' AND coalesce("error", '') = $2`,
  // updatedAt is NOT bumped by the notes: the claim's age (ops alert) keeps counting from the purchase attempt.
  noteFirstAbsence: `UPDATE "SupplierPurchaseClaim" SET "error" = 'reconcile:absent_1@' || $3 || ' | ' || coalesce("error", '')
WHERE "id" = $1 AND "status" = 'uncertain' AND coalesce("error", '') = $2`,
  /** DIV-5 — references recorded at send time for this claim (every path). */
  recordedSentReferences: `SELECT DISTINCT "reference" AS "ref" FROM "SupplierPurchaseSentReference" WHERE "claimId" = $1 ORDER BY 1`,
  /** W7 — the batch-engine references under which this order line may have been sent ($1 = Order.id). */
  sentEngineReferences: `SELECT DISTINCT 'afb-' || s."batchId" || '-' || s."id" AS "ref"
FROM "SupplierFulfillmentOrderLine" l JOIN "SupplierFulfillmentOrder" s ON s."id" = l."supplierFulfillmentOrderId"
WHERE l."orderId" = $1 ORDER BY 1`,
  confirmAbsence: `UPDATE "SupplierPurchaseClaim" SET "error" = 'reconcile:confirmed_absent@' || $3 || ' | ' || coalesce("error", '')
WHERE "id" = $1 AND "status" = 'uncertain' AND coalesce("error", '') = $2`,
} as const

type RawDb = {
  $queryRawUnsafe<R = unknown>(sql: string, ...values: unknown[]): Promise<R>
  $executeRawUnsafe(sql: string, ...values: unknown[]): Promise<number>
}

export type ReconcileReport = {
  checked: number
  found: Array<{ id: string; supplierOrderId: string }>
  firstAbsences: string[]
  confirmedAbsent: string[]
  lostRace: string[]
  waiting: Array<{ id: string; reason: string }>
  opsAlerts: string[]
}

/**
 * One pass over a channel's uncertain claims. `lookup` asks the supplier with EVERY reference we may have sent (W7:
 * `lookupTargetOf` — the order id and each batch-engine `afb-…` reference). Never throws for one claim; a lookup that throws is an
 * `error` (nothing changes).
 */
export async function reconcileUncertainClaims(args: {
  db: RawDb
  channel: string
  lookup: (target: LookupTarget) => Promise<SupplierLookup>
  now?: Date
  limit?: number
  minAgeMs?: number
  minAbsentGapMs?: number
  alertAfterMs?: number
}): Promise<ReconcileReport> {
  const now = args.now ?? new Date()
  const rows = await args.db.$queryRawUnsafe<Array<{ id: string; channel: string; error: string | null; updatedAt: Date | string }>>(
    RECONCILE_SQL.listUncertain,
    args.channel,
    Math.min(500, Math.max(1, args.limit ?? 100)),
  )
  const report: ReconcileReport = { checked: 0, found: [], firstAbsences: [], confirmedAbsent: [], lostRace: [], waiting: [], opsAlerts: [] }
  for (const r of rows) {
    const claim: UncertainClaim = { id: r.id, channel: r.channel, error: r.error, updatedAt: dbTimestampToDate(r.updatedAt) }
    report.checked += 1
    if (needsOpsAlert(claim, now, args.alertAfterMs ?? 2 * 3600_000)) report.opsAlerts.push(claim.id)
    let lookup: SupplierLookup
    try {
      lookup = await args.lookup(await lookupTargetOf(args.db, claim.id))
    } catch (e) {
      lookup = { kind: "error", detail: e instanceof Error ? e.message : String(e) }
    }
    const d = decideReconcileStep({
      claim,
      lookup,
      now,
      minAgeMs: args.minAgeMs ?? 10 * 60_000,
      minAbsentGapMs: args.minAbsentGapMs ?? 30 * 60_000,
    })
    const read = claim.error ?? ""
    let n = -1
    if (d.action === "mark_found") n = await args.db.$executeRawUnsafe(RECONCILE_SQL.markFound, claim.id, read, d.supplierOrderId)
    else if (d.action === "note_first_absence")
      n = await args.db.$executeRawUnsafe(RECONCILE_SQL.noteFirstAbsence, claim.id, read, d.at.toISOString())
    else if (d.action === "confirm_absence")
      n = await args.db.$executeRawUnsafe(RECONCILE_SQL.confirmAbsence, claim.id, read, d.at.toISOString())
    else report.waiting.push({ id: claim.id, reason: d.reason })
    if (n === 0) report.lostRace.push(claim.id)
    else if (n === 1) {
      if (d.action === "mark_found") report.found.push({ id: claim.id, supplierOrderId: d.supplierOrderId })
      if (d.action === "note_first_absence") report.firstAbsences.push(claim.id)
      if (d.action === "confirm_absence") report.confirmedAbsent.push(claim.id)
    }
  }
  return report
}

/**
 * W7 — every reference that may have been sent for a claim. A failed read THROWS (the runner turns it into a lookup
 * error: nothing changes), never "no reference" — searching fewer references could conclude a false absence.
 */
export async function lookupTargetOf(db: RawDb, claimId: string): Promise<LookupTarget> {
  // DIV-5: every reference recorded at send time (SupplierPurchaseSentReference), whatever the path. Unreadable →
  // throws (lookup error, nothing concluded): searching fewer references could conclude a false absence.
  const recorded = (await db.$queryRawUnsafe<Array<{ ref: string }>>(RECONCILE_SQL.recordedSentReferences, claimId)).map((r) => r.ref)
  if (!claimId.startsWith("order:")) return { claimId, orderId: null, sentReferences: [...new Set([claimId, ...recorded])].sort() }
  const orderId = claimId.slice("order:".length).trim()
  const rows = await db.$queryRawUnsafe<Array<{ ref: string }>>(RECONCILE_SQL.sentEngineReferences, orderId)
  return { claimId, orderId, sentReferences: [...new Set([orderId, ...rows.map((r) => r.ref), ...recorded])].sort() }
}
