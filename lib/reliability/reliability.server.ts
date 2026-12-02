/**
 * Durable webhook inbox + transactional outbox — server functions (prototype, NOT wired to any route yet).
 * `db` is the Prisma client OR an interactive-transaction client: both expose `$queryRawUnsafe` / `$executeRawUnsafe`.
 *
 * Usage contract for a webhook handler (see claude/architecture-webhook-inbox-outbox.md):
 *
 *   const claim = await claimInboxEvent(prisma, { provider, eventKey, … })
 *   if (claim.kind !== "claimed") return ok(claim.kind)            // done → duplicate; busy → 409, provider retries
 *   try {
 *     await prisma.$transaction(async (tx) => {
 *       await completeInboxEventInTx(tx, claim, "applied")         // FIRST: fenced + row lock
 *       if (version && !(await advanceResourceVersion(tx, …))) return   // stale: done, nothing applied
 *       …business writes…
 *       await enqueueOutboxInTx(tx, { kind: "email.order_shipped", dedupeKey: `order_shipped:${id}`, payload: { orderId } })
 *     })
 *   } catch (e) {
 *     await failInboxEvent(prisma, claim, codeOf(e))                // claimable again; never "processed" after a failure
 *     throw e                                                      // 500 → the provider retries
 *   }
 */
import {
  advanceVersionSql,
  claimSql,
  claimStateSql,
  completeSql,
  failSql,
  inboxHealthSql,
  purgeDoneSql,
  stuckSql,
  type BuiltSql,
} from "@/lib/reliability/inbox-sql"
import {
  claimDueSql,
  enqueueSql,
  exhaustExpiredSql,
  expireStaleSql,
  markFailedSql,
  replayDeadSql,
  markSentSql,
  outboxHealthSql,
} from "@/lib/reliability/outbox-sql"

export type RawSqlClient = {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>
}

const q = <T>(db: RawSqlClient, b: BuiltSql) => db.$queryRawUnsafe<T>(b.sql, ...b.params)
const x = (db: RawSqlClient, b: BuiltSql) => db.$executeRawUnsafe(b.sql, ...b.params)

// ------------------------------------------------------------------------------------------------------------- inbox

export type InboxClaim = { kind: "claimed"; id: string; token: string; attempts: number }
export type InboxClaimResult = InboxClaim | { kind: "done"; outcome: string | null } | { kind: "busy" }

export class InboxLeaseLostError extends Error {
  constructor() {
    super("inbox lease lost: another worker took this event over — rolling back")
    this.name = "InboxLeaseLostError"
  }
}

export async function claimInboxEvent(db: RawSqlClient, input: Parameters<typeof claimSql>[0]): Promise<InboxClaimResult> {
  const rows = await q<Array<{ id: string; token: string; attempts: number }>>(db, claimSql(input))
  if (rows[0]) return { kind: "claimed", id: rows[0].id, token: rows[0].token, attempts: Number(rows[0].attempts) }
  const state = await q<Array<{ status: string; outcome: string | null }>>(db, claimStateSql(input.provider, input.eventKey))
  if (state[0]?.status === "done") return { kind: "done", outcome: state[0].outcome }
  return { kind: "busy" }
}

/** Throws InboxLeaseLostError when this worker no longer owns the event: the surrounding transaction must roll back. */
export async function completeInboxEventInTx(tx: RawSqlClient, claim: InboxClaim, outcome: string): Promise<void> {
  if ((await x(tx, completeSql(claim.id, claim.token, outcome))) !== 1) throw new InboxLeaseLostError()
}

/** Never throws (a failed bookkeeping write must not hide the original error); returns whether it was recorded. */
export async function failInboxEvent(db: RawSqlClient, claim: InboxClaim, code: string): Promise<boolean> {
  try {
    return (await x(db, failSql(claim.id, claim.token, code))) === 1
  } catch {
    return false
  }
}

/** true = strictly newer than the last applied version of this resource (and recorded); false = stale or equal. */
export async function advanceResourceVersion(
  tx: RawSqlClient,
  provider: string,
  resourceKey: string,
  version: { kind: string; value: string },
): Promise<boolean> {
  return (await q<unknown[]>(tx, advanceVersionSql(provider, resourceKey, version.kind, version.value))).length === 1
}

export const listStuckInboxEvents = (db: RawSqlClient, limit = 100) =>
  q<
    Array<{ id: string; provider: string; eventKey: string; status: string; attempts: number; lastErrorCode: string | null; hasPayload: boolean; ageSec: number }>
  >(db, stuckSql(limit))
export const purgeDoneInboxEvents = (db: RawSqlClient, olderThanDays = 30) => x(db, purgeDoneSql(olderThanDays))

// ------------------------------------------------------------------------------------------------------------ outbox

export async function enqueueOutboxInTx(tx: RawSqlClient, input: Parameters<typeof enqueueSql>[0]): Promise<{ created: boolean }> {
  return { created: (await q<unknown[]>(tx, enqueueSql(input))).length === 1 }
}

export type OutboxItem = {
  id: string
  kind: string
  dedupeKey: string
  payload: unknown
  templateVersion: string | null
  attempts: number
  maxAttempts: number
  token: string
}

/** A sender receives the outbox id as idempotency key; it re-reads personal data itself (never stored in the row). */
export type OutboxSender = (item: OutboxItem, ctx: { idempotencyKey: string }) => Promise<{ providerMessageId?: string | null }>

export type DrainReport = {
  claimed: number
  sent: number
  retried: number
  dead: number
  fencedOut: number
  exhausted: number
  /** Rows past their `notAfter`, closed without being sent. */
  expired: number
}

export async function drainOutbox(
  db: RawSqlClient,
  senders: Record<string, OutboxSender>,
  opts: { limit?: number; leaseMs?: number; errorCode?: (e: unknown) => string } = {},
): Promise<DrainReport> {
  const report: DrainReport = { claimed: 0, sent: 0, retried: 0, dead: 0, fencedOut: 0, exhausted: 0, expired: 0 }
  report.expired = await x(db, expireStaleSql())
  report.exhausted = await x(db, exhaustExpiredSql())
  const items = await q<OutboxItem[]>(db, claimDueSql(opts.limit ?? 20, opts.leaseMs))
  report.claimed = items.length
  const codeOf = opts.errorCode ?? ((e: unknown) => (e instanceof Error ? e.name : "unknown_error"))
  for (const item of items) {
    const sender = senders[item.kind]
    try {
      if (!sender) throw Object.assign(new Error("no sender"), { name: "no_sender_for_kind" })
      const out = await sender(item, { idempotencyKey: item.id })
      if ((await x(db, markSentSql(item.id, item.token, out.providerMessageId ?? null))) === 1) report.sent++
      else report.fencedOut++ // our lease expired meanwhile: another worker owns the row (possible duplicate send)
    } catch (e) {
      const rows = await q<Array<{ status: string }>>(db, markFailedSql(item.id, item.token, codeOf(e)))
      if (rows[0]?.status === "dead") report.dead++
      else if (rows[0]) report.retried++
      else report.fencedOut++
    }
  }
  return report
}

/**
 * DEAD-LETTER REPLAY (human decision): a `dead` row gets `extraAttempts` more and is due now. Refused (false) for a
 * row that is not dead, already replayed 5 times, or past its `notAfter`. The sender MUST stay idempotent on the
 * outbox id (the provider may have accepted an earlier attempt).
 */
export async function replayDeadOutbox(
  db: RawSqlClient,
  args: { id: string; by: string; extraAttempts?: number },
): Promise<boolean> {
  return (await q<unknown[]>(db, replayDeadSql(args.id, args.by, args.extraAttempts))).length === 1
}

// ------------------------------------------------------------------------------------------------------------ health

export async function readReliabilityHealth(db: RawSqlClient) {
  const [inbox] = await q<Array<Record<string, number>>>(db, inboxHealthSql())
  const [outbox] = await q<Array<Record<string, number>>>(db, outboxHealthSql())
  return { inbox: inbox ?? {}, outbox: outbox ?? {} }
}
