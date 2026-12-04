/**
 * K6 — EXPIRY of supplier-purchase claims (rule decided by session A: `claim-lifecycle.ts`, event `expired`, invariant
 * C2). A claim left `claimed` past its deadline (crash mid-send, killed worker) MAY have reached the supplier: it
 * becomes `uncertain` (blocking, a person decides) — expiry NEVER releases a key.
 *
 * Mechanics (one compare-and-set statement, safe under concurrency):
 *   - only `status = 'claimed' AND updatedAt < now() - deadline`;
 *   - the token is cleared, so the late holder can no longer settle (`settleAll` requires status claimed + token) nor
 *     debit the wallet: its supplier answer arrives as a LATE answer (webhook attach / reconciler → placed);
 *   - `uncertain` is never re-claimable (`tryClaim` only takes `rejected` with no money).
 * NOT wired to any cron: running it is an ops / owner decision (it writes). Default deadline 30 min — longer than any
 * placement (BullMQ placements re-check the channel before running and settle within minutes).
 */
export const CLAIM_EXPIRY_DEFAULT_MS = 30 * 60_000

export const EXPIRE_STALE_CLAIMS_SQL = `UPDATE "SupplierPurchaseClaim"
SET "status" = 'uncertain', "token" = NULL,
  "error" = 'expired_in_flight: no settlement within the deadline, the supplier may have the order | ' || coalesce("error", ''),
  "updatedAt" = now()
WHERE "status" = 'claimed' AND "updatedAt" < now() - ($1::bigint * interval '1 millisecond')
RETURNING "id", "channel"`

type RawDb = { $queryRawUnsafe<R = unknown>(sql: string, ...values: unknown[]): Promise<R> }

export async function expireStaleSupplierClaims(
  db: RawDb,
  opts: { deadlineMs?: number } = {},
): Promise<Array<{ id: string; channel: string }>> {
  const deadline = Math.max(60_000, Math.floor(opts.deadlineMs ?? CLAIM_EXPIRY_DEFAULT_MS)) // never below 1 min
  const rows = await db.$queryRawUnsafe<Array<{ id: string; channel: string }>>(EXPIRE_STALE_CLAIMS_SQL, deadline)
  for (const r of rows) console.warn("[supplier-purchase]", { result: "claim_expired_in_flight", key: r.id, channel: r.channel })
  return rows
}
