import { decidePayoutGate, payoutGateMode, type PayoutGateDecision, type PayoutGateMode } from "@/lib/finance/payout-gate"
import { evaluatePayoutPreflight, type PreflightResult } from "@/lib/finance/payout-preflight"
import { gatherPayoutPreflight, stripeKeyMode, type PreflightStripe } from "@/lib/finance/payout-preflight.server"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import { declaredStripeMode } from "@/lib/stripe-mode"

/** Same window as the hourly preflight cron. */
export const PAYOUT_GATE_SINCE_DAYS = 120
/** Computing the verdict may not eat the payout run's own budget: past this, it is a BLOCK (fail closed). */
export const PAYOUT_GATE_COMPUTE_TIMEOUT_MS = 60_000
/** At most one ops alert per distinct reason set per instance per hour (a BLOCK repeats every run). */
export const PAYOUT_GATE_ALERT_THROTTLE_MS = 60 * 60 * 1000

const lastAlertAt = new Map<string, number>()

async function computePreflightNow(now: Date): Promise<PreflightResult> {
  const [{ getStripeClient }, { prisma }] = await Promise.all([import("@/lib/stripe"), import("@/lib/prisma")])
  const input = await gatherPayoutPreflight({
    stripe: getStripeClient() as unknown as PreflightStripe,
    db: prisma,
    keyMode: stripeKeyMode(process.env.STRIPE_SECRET_KEY),
    sinceDays: PAYOUT_GATE_SINCE_DAYS,
  })
  return evaluatePayoutPreflight({ ...input, declaredMode: declaredStripeMode(process.env.AFFISELL_STRIPE_MODE) }, now)
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`preflight took more than ${ms} ms`), { name: "PayoutGateTimeout" })), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

/**
 * Decides whether THIS payout run may pay. Never throws: any failure to compute is a BLOCK verdict (which only stops
 * the run in `enforce` mode). Leaves a structured trace (`[payout-gate]`) on every run and alerts ops (throttled)
 * when a BLOCK is seen in `warn` / `enforce`.
 */
export async function evaluatePayoutGateForRun(deps: {
  job: string
  mode?: PayoutGateMode
  now?: Date
  compute?: (now: Date) => Promise<PreflightResult>
  alert?: (text: string) => Promise<unknown>
  timeoutMs?: number
} = { job: "payout" }): Promise<PayoutGateDecision> {
  const mode = deps.mode ?? payoutGateMode(process.env.PAYOUT_PREFLIGHT_GATE)
  const now = deps.now ?? new Date()
  if (mode === "off") {
    const d = decidePayoutGate({ mode, result: null, now })
    console.log("[payout-gate]", { job: deps.job, mode, verdict: d.verdict, allowed: d.allowed })
    return d
  }
  let result: PreflightResult | null = null
  let computeError: string | null = null
  try {
    result = await withTimeout((deps.compute ?? computePreflightNow)(now), deps.timeoutMs ?? PAYOUT_GATE_COMPUTE_TIMEOUT_MS)
  } catch (e) {
    computeError = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 200) : "error"
  }
  let decision: PayoutGateDecision
  try {
    decision = decidePayoutGate({ mode, result, computeError, now })
  } catch (e) {
    decision = decidePayoutGate({ mode, result: null, computeError: e instanceof Error ? e.name : "decision_error", now })
  }
  console.log("[payout-gate]", {
    job: deps.job,
    mode,
    verdict: decision.verdict,
    allowed: decision.allowed,
    generatedAt: decision.generatedAt,
    reasons: decision.reasons,
  })
  if (decision.alert) {
    const key = `${mode}|${decision.reasons.join(",")}`
    const last = lastAlertAt.get(key) ?? 0
    if (now.getTime() - last >= PAYOUT_GATE_ALERT_THROTTLE_MS) {
      lastAlertAt.set(key, now.getTime())
      await (deps.alert ?? opsWebhookAlert)(
        [
          decision.allowed
            ? ":warning: *Versements : le préflight AURAIT bloqué ce passage* (mode warn, rien n'est arrêté)"
            : ":octagonal_sign: *Versements arrêtés par le préflight* (mode enforce) — aucun transfert ce passage",
          `• job ${deps.job} · raisons : ${decision.reasons.join(", ") || "—"}`,
          "Les tentatives restent PENDING, intactes ; le prochain passage juge de nouveau.",
        ].join("\n"),
      ).catch(() => {})
    }
  }
  return decision
}

/** Tests only. */
export function __resetPayoutGateAlertsForTests() {
  lastAlertAt.clear()
}

/**
 * Per-call money-out paths (agent withdrawal, Lightning, Legion override, auto-order supplier payment, blind dropship):
 * one transfer per call, so the preflight is NOT recomputed per call. The decision is shared per instance for at most
 * `MONEY_OUT_GATE_CACHE_MS` (< the 15-min age limit) and one computation is in flight at a time. In `off` / `observe`
 * nothing is computed on these paths (they must not pay the preflight's latency for a log line); in `warn` / `enforce`
 * the real decision applies. A path refused here must leave nothing half-done: each call site checks BEFORE any write.
 */
export const MONEY_OUT_GATE_CACHE_MS = 5 * 60 * 1000

let moneyOutCache: { decision: PayoutGateDecision; atMs: number } | null = null
let moneyOutInflight: Promise<PayoutGateDecision> | null = null

export class PayoutsPausedError extends Error {
  constructor(
    readonly path: string,
    readonly reasons: string[],
  ) {
    super(`payouts_paused: the payout preflight is BLOCKED (${reasons.join(", ") || "unknown"}) — ${path} not paid`)
    this.name = "PayoutsPausedError"
  }
}

export async function payoutGateForMoneyOut(
  path: string,
  deps: { mode?: PayoutGateMode; now?: Date; evaluate?: typeof evaluatePayoutGateForRun } = {},
): Promise<PayoutGateDecision> {
  const mode = deps.mode ?? payoutGateMode(process.env.PAYOUT_PREFLIGHT_GATE)
  const now = deps.now ?? new Date()
  if (mode === "off" || mode === "observe") {
    return { mode, verdict: "SKIPPED", allowed: true, generatedAt: null, reasons: [], alert: false }
  }
  if (moneyOutCache && moneyOutCache.decision.mode === mode && now.getTime() - moneyOutCache.atMs < MONEY_OUT_GATE_CACHE_MS) {
    const d = moneyOutCache.decision
    if (!d.allowed) console.warn("[payout-gate]", { job: `money_out:${path}`, mode, verdict: d.verdict, allowed: false, cached: true })
    return d
  }
  moneyOutInflight ??= (deps.evaluate ?? evaluatePayoutGateForRun)({ job: `money_out:${path}`, mode, now }).finally(() => {
    moneyOutInflight = null
  })
  const decision = await moneyOutInflight
  moneyOutCache = { decision, atMs: now.getTime() }
  return decision
}

/** Tests only. */
export function __resetMoneyOutGateForTests() {
  moneyOutCache = null
  moneyOutInflight = null
}
