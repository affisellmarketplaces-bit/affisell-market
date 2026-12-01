/**
 * AI spend fuse — a GLOBAL, trust-tiered budget for paid-model calls (prototype, 2026-12-01, NOT wired to any route).
 *
 * Why: per-visitor rate limits bound what ONE visitor costs, not what Affisell pays. A botnet of N addresses, each
 * staying just under its limit, costs N × limit. Nothing today caps the total. The fuse keeps a running spend per
 * route (and optionally a global one) in the shared store and, as the budget fills, stops serving the least trusted
 * traffic first:
 *
 *   anonymous   served until the window's spend reaches `ceilings.anonymous` (default 60 % of the budget)
 *   signed_in   until 85 %
 *   trusted     (supplier, admin, paying plan) until 100 % — the people who pay are the last to be cut
 *
 * Every decision is EXPLAINED ({ allowed, reason, tier, spentRatio, ceiling }) so a refusal can be shown, logged and
 * audited without any personal data (no IP, no user id in the record).
 *
 * Failure policy: if the store does not answer, the fuse ALLOWS (reason `store_unavailable`) — it is a second layer
 * behind the per-visitor limits, and an outage of the budget store must never take the AI features down by itself.
 *
 * Switch `AI_SPEND_FUSE` = `off` (DEFAULT) | `shadow` (decides, logs what it would refuse, always allows) | `enforce`.
 */

export type TrustTier = "anonymous" | "signed_in" | "trusted"

export type FuseRouteConfig = {
  /** Budget for one window, in micro-euros (1 € = 1 000 000). */
  budgetMicroEur: number
  windowMs: number
  /** Estimated cost of ONE call in micro-euros (owner-configured estimate, not a measured price). */
  costMicroEur: number
  /** Fraction of the budget after which a tier is no longer served. Must be increasing with trust. */
  ceilings?: Partial<Record<TrustTier, number>>
}

export const DEFAULT_CEILINGS: Record<TrustTier, number> = { anonymous: 0.6, signed_in: 0.85, trusted: 1 }

export type FuseMode = "off" | "shadow" | "enforce"

export function aiSpendFuseMode(env: NodeJS.ProcessEnv = process.env): FuseMode {
  const v = env.AI_SPEND_FUSE?.trim().toLowerCase()
  return v === "shadow" || v === "enforce" ? v : "off"
}

export type FuseReason = "fuse_off" | "within_budget" | "tier_ceiling_reached" | "store_unavailable" | "bad_config"

export type FuseDecision = {
  allowed: boolean
  /** What the fuse WOULD decide (equals `allowed` in enforce mode; may differ in shadow mode). */
  wouldAllow: boolean
  reason: FuseReason
  route: string
  tier: TrustTier
  /** Spend of the window BEFORE this call, as a fraction of the budget (rounded to 0.001). */
  spentRatio: number
  ceiling: number
  retryAfterSec?: number
}

/** Atomic "add if it stays under the cap". */
export type SpendStore = {
  tryAdd(key: string, amount: number, cap: number, windowMs: number): Promise<{ added: boolean; total: number; resetInMs: number }>
}

/**
 * Same contract in Redis: one script, so concurrent calls can never overshoot the cap together. A counter holding
 * anything but a non-negative integer (garbage, wrong type) is reset — found by the real-Redis test: GET returned the
 * garbage and the following INCRBY failed.
 */
export const SPEND_SCRIPT = `local ok, cur = pcall(redis.call, 'GET', KEYS[1])
if not ok or (cur and not string.match(cur, '^%d+$')) then
  redis.call('DEL', KEYS[1])
  cur = false
end
cur = tonumber(cur) or 0
local amt = tonumber(ARGV[1])
local cap = tonumber(ARGV[2])
local t = redis.call('PTTL', KEYS[1])
if cur + amt > cap then
  return {0, cur, t}
end
local total = redis.call('INCRBY', KEYS[1], amt)
if total == amt or t < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  t = tonumber(ARGV[3])
end
return {1, total, t}`

/** In-process store: tests, simulations, single-instance dev. */
export function memorySpendStore(now: () => number = Date.now): SpendStore {
  const m = new Map<string, { total: number; resetAt: number }>()
  return {
    async tryAdd(key, amount, cap, windowMs) {
      const t = now()
      let b = m.get(key)
      if (!b || t >= b.resetAt) {
        b = { total: 0, resetAt: t + windowMs }
        m.set(key, b)
      }
      if (b.total + amount > cap) return { added: false, total: b.total, resetInMs: b.resetAt - t }
      b.total += amount
      return { added: true, total: b.total, resetInMs: b.resetAt - t }
    },
  }
}

const round = (x: number) => Math.round(x * 1000) / 1000

export function validateFuseConfig(cfg: FuseRouteConfig): string | null {
  if (!(cfg.budgetMicroEur > 0) || !(cfg.costMicroEur > 0) || !(cfg.windowMs >= 1000)) return "non_positive"
  const c = { ...DEFAULT_CEILINGS, ...cfg.ceilings }
  if (!(c.anonymous > 0 && c.anonymous <= c.signed_in && c.signed_in <= c.trusted && c.trusted <= 1)) return "ceilings_order"
  return null
}

export async function checkAiSpend(input: {
  route: string
  tier: TrustTier
  config: FuseRouteConfig | undefined
  store: SpendStore | null
  mode?: FuseMode
  log?: (line: Record<string, unknown>) => void
}): Promise<FuseDecision> {
  const mode = input.mode ?? aiSpendFuseMode()
  const log = input.log ?? ((l) => console.warn("[ai-spend-fuse]", l))
  const base = { route: input.route, tier: input.tier }
  if (mode === "off") return { ...base, allowed: true, wouldAllow: true, reason: "fuse_off", spentRatio: 0, ceiling: 1 }

  const cfg = input.config
  const bad = cfg ? validateFuseConfig(cfg) : "missing"
  if (!cfg || bad) {
    log({ result: "bad_config", route: input.route, problem: bad })
    return { ...base, allowed: true, wouldAllow: true, reason: "bad_config", spentRatio: 0, ceiling: 1 }
  }
  const ceiling = { ...DEFAULT_CEILINGS, ...cfg.ceilings }[input.tier]
  const cap = Math.floor(cfg.budgetMicroEur * ceiling)

  let r: Awaited<ReturnType<SpendStore["tryAdd"]>>
  try {
    if (!input.store) throw new Error("no store")
    r = await input.store.tryAdd(`aifuse:${input.route}`, cfg.costMicroEur, cap, cfg.windowMs)
  } catch {
    log({ result: "store_unavailable_allow", route: input.route })
    return { ...base, allowed: true, wouldAllow: true, reason: "store_unavailable", spentRatio: 0, ceiling }
  }

  const spentBefore = r.added ? r.total - cfg.costMicroEur : r.total
  const decision: FuseDecision = {
    ...base,
    allowed: r.added,
    wouldAllow: r.added,
    reason: r.added ? "within_budget" : "tier_ceiling_reached",
    spentRatio: round(spentBefore / cfg.budgetMicroEur),
    ceiling,
    ...(r.added ? {} : { retryAfterSec: Math.max(1, Math.ceil(r.resetInMs / 1000)) }),
  }
  if (!r.added) log({ result: mode === "shadow" ? "shadow_would_refuse" : "refused", ...decision })
  if (mode === "shadow") return { ...decision, allowed: true }
  return decision
}

/** Trust tier from a session: the people who pay (supplier, admin, paying plan) are served last-cut. */
export function trustTierFromSession(
  session: { user?: { id?: string | null; role?: string | null; isPro?: boolean | null } | null } | null | undefined,
): TrustTier {
  const user = session?.user
  if (!user?.id) return "anonymous"
  const role = String(user.role ?? "").toUpperCase()
  if (role === "SUPPLIER" || role === "ADMIN" || user.isPro === true) return "trusted"
  return "signed_in"
}
