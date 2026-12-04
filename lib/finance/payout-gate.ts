/**
 * Payout gate (FIN-07 step 2, 03/12/2026): the payout preflight stops paying out instead of only alerting.
 *
 * The verdict is computed AT THE START OF EACH PAYOUT RUN (Stripe LIST calls + SELECTs, read-only) — so it is always
 * fresh, needs no storage (no migration) and two concurrent runs each judge for themselves. `assertPayoutPreflightAllows`
 * still refuses a result that is missing, incomplete, older than 15 min or from the future.
 *
 * Rollout switch `PAYOUT_PREFLIGHT_GATE`, read per run:
 *  - `off`      nothing is computed (escape hatch, e.g. Stripe listing outage that would hold every payout);
 *  - `observe`  DEFAULT — computed and logged (`[payout-gate]`), never stops anything, never alerts;
 *  - `warn`     as observe, plus an ops alert (throttled) when the run WOULD have been stopped;
 *  - `enforce`  a BLOCK stops the run before any attempt is read: nothing is paid, attempts stay PENDING untouched,
 *               the next run judges again. An error while computing the verdict is a BLOCK (no data ≠ no problem).
 * Anything but exactly one of these words is `observe`: a typo never blocks and never silently disables.
 *
 * Pure decision here; the I/O lives in `payout-gate.server.ts`.
 */
import {
  assertPayoutPreflightAllows,
  PayoutPreflightBlockedError,
  type PreflightResult,
} from "@/lib/finance/payout-preflight"

export type PayoutGateMode = "off" | "observe" | "warn" | "enforce"
export type PayoutGateVerdict = "PASS" | "WARN" | "BLOCK" | "SKIPPED"

export function payoutGateMode(raw: string | undefined): PayoutGateMode {
  const v = raw?.trim()
  return v === "off" || v === "observe" || v === "warn" || v === "enforce" ? v : "observe"
}

export type PayoutGateDecision = {
  mode: PayoutGateMode
  verdict: PayoutGateVerdict
  /** false only in `enforce` mode on a BLOCK. */
  allowed: boolean
  /** When the preflight data was read (null when not computed or failed). */
  generatedAt: string | null
  /** Check ids (or the error / staleness reason) behind a BLOCK or a WARN. */
  reasons: string[]
  /** `warn`/`enforce` on a BLOCK: an ops alert is due (the caller throttles). */
  alert: boolean
}

/**
 * Pure: turns a preflight result (or the error that prevented it) into the gate's decision for this run.
 * `computeError` set = the verdict could not be computed = BLOCK.
 */
export function decidePayoutGate(args: {
  mode: PayoutGateMode
  result: PreflightResult | null
  computeError?: string | null
  now: Date
}): PayoutGateDecision {
  const { mode } = args
  if (mode === "off") return { mode, verdict: "SKIPPED", allowed: true, generatedAt: null, reasons: [], alert: false }

  let verdict: PayoutGateVerdict
  let reasons: string[]
  if (args.computeError) {
    verdict = "BLOCK"
    reasons = [`preflight_unavailable: ${args.computeError}`]
  } else {
    try {
      assertPayoutPreflightAllows(args.result, { now: args.now })
      const warnings = args.result!.checks.filter((c) => c.status === "WARNING").map((c) => c.id)
      verdict = warnings.length > 0 ? "WARN" : "PASS"
      reasons = warnings
    } catch (e) {
      if (!(e instanceof PayoutPreflightBlockedError)) throw e
      verdict = "BLOCK"
      const blocked = e.result.checks.filter((c) => c.status === "BLOCKED")
      reasons = blocked.length > 0 ? blocked.map((c) => (c.id === "stripe_key_mode" && e.result.generatedAt === new Date(0).toISOString() ? c.summary : c.id)) : [e.message]
    }
  }
  const block = verdict === "BLOCK"
  return {
    mode,
    verdict,
    allowed: !(block && mode === "enforce"),
    generatedAt: args.result?.generatedAt ?? null,
    reasons,
    alert: block && (mode === "warn" || mode === "enforce"),
  }
}
