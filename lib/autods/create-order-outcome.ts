/**
 * How to read AutoDS's answer to "create this order" — the ONE place that decides whether an order may exist. Pure.
 *
 * Rule (A's cross-review of #76, D1): only answers that PROVE nothing was created are a refusal; everything else that
 * is not a success is `uncertain` — AutoDS may have created (and bought) it, so it is never sent again automatically.
 *   - 2xx                                    → placed
 *   - 400 · 401 · 403 · 404 · 422 · 429      → rejected (validation, auth, unknown resource, unprocessable, rate limit)
 *   - anything else (3xx, 408 timeout, 409 conflict, 425 too early, 499 client closed, other 4xx, 5xx) → uncertain
 * A `rejected` claim may be claimed again; an `uncertain` one never is (guard.server.ts), until reconciled.
 */
export const AUTODS_DEFINITIVE_REFUSALS: ReadonlySet<number> = new Set([400, 401, 403, 404, 422, 429])

export type AutoDsCreateOutcomeKind = "placed" | "rejected" | "uncertain"

export function classifyAutoDsCreateStatus(status: number): AutoDsCreateOutcomeKind {
  if (!Number.isInteger(status)) return "uncertain"
  if (status >= 200 && status < 300) return "placed"
  if (AUTODS_DEFINITIVE_REFUSALS.has(status)) return "rejected"
  return "uncertain"
}

/**
 * Operational `autodsStatus` written for each outcome. `UNCERTAIN` is NOT `FAILED`: ops must not re-buy it by hand
 * (the supplier may have it), and the open-orders poller (PENDING / PROCESSING with an AutoDS id) leaves it alone —
 * reconciliation (by our `sell_site_order_id`) decides.
 */
export const AUTODS_UNCERTAIN_STATUS = "UNCERTAIN"
export const AUTODS_REFUSED_STATUS = "FAILED"
