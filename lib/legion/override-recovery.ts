/**
 * Légion sponsor override — RECOVERY after a refund or a lost dispute. STUDY COMPONENT, NOT WIRED.
 *
 * Today a paid override (`MerchantPayoutLedger` entryType `LEGION_OVERRIDE`, role `LEGION_SPONSOR`) is never taken
 * back: the reversal engine only knows the TransferAttempt roles SUPPLIER / AFFILIATE / LIGHTNING. Whether the sponsor
 * should bear refunds is a POLICY decision (owner). This module only answers, for a given policy, "how much would be
 * taken back now, and under which idempotency key" — pure, deterministic, nothing moves money, nothing calls it in the
 * app. `LEGION_RECOVERY_POLICIES` lists the candidates compared in `claude/legion-recovery-study` (project doc).
 *
 * Shared rules, whatever the policy:
 *  - never more than what was really paid (`paidCents`, from the ledger, not the theoretical 2 %);
 *  - CUMULATIVE target, not per-event deltas: the amount to reverse now = target(state now) − already recovered. A
 *    replayed or out-of-order event computes the same target, so it can never recover twice; a smaller target after a
 *    larger one (a refund that later failed — #51) recovers nothing and is reported as `over_recovered`, never "given
 *    back" automatically;
 *  - the idempotency key is derived from the order and the cumulative target, so two concurrent runs that see the same
 *    state send the same Stripe request (Stripe dedupes it), and a later, larger target gets a new key;
 *  - below `minReversalCents` nothing is sent (a reversal is an operation with support cost; the remainder is kept as
 *    `deferredCents` and is picked up by the next, larger target).
 */

export const LEGION_RECOVERY_POLICIES = ["none", "proportional", "full_on_full_refund", "proportional_after_vesting"] as const
export type LegionRecoveryPolicy = (typeof LEGION_RECOVERY_POLICIES)[number]

export type LegionRecoveryInput = {
  orderId: string
  policy: LegionRecoveryPolicy
  /** Override really transferred to the sponsor (sum of LEGION_OVERRIDE ledger rows on a real rail). */
  paidCents: number
  /** Already taken back from the sponsor (future LEGION_RECOVERY ledger rows / Stripe reversals of that transfer). */
  alreadyRecoveredCents: number
  /** What the buyer was charged for the order (orderChargedTotalCents). */
  chargedCents: number
  /** Refunds that really reached the buyer (outstanding statuses only — `isOutstandingRefundStatus`). */
  refundedCents: number
  /** A dispute on the charge was LOST (the platform lost the whole charge). */
  disputeLost: boolean
  /** Only for `proportional_after_vesting`: the override is acquired for good once this date has passed. */
  vestedAt?: Date | null
  /** Date of the event being evaluated (refund / dispute). */
  eventAt?: Date | null
  minReversalCents?: number
}

export type LegionRecoveryPlan = {
  orderId: string
  policy: LegionRecoveryPolicy
  /** What should have been taken back in total, in the state described. */
  targetCents: number
  /** To reverse NOW (0 = nothing to send). */
  reverseCents: number
  /** Owed by the sponsor but below the minimum: wait for a larger target. */
  deferredCents: number
  /** More was already recovered than the state now justifies (e.g. a refund that failed afterwards). Never auto-returned. */
  overRecoveredCents: number
  idempotencyKey: string | null
  reason:
    | "policy_none"
    | "nothing_paid"
    | "no_loss"
    | "vested"
    | "below_minimum"
    | "already_recovered"
    | "over_recovered"
    | "recover"
}

const int = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0)

export function legionRecoveryTargetCents(input: LegionRecoveryInput): number {
  const paid = int(input.paidCents)
  const charged = int(input.chargedCents)
  const refunded = Math.min(int(input.refundedCents), charged > 0 ? charged : int(input.refundedCents))
  if (paid === 0) return 0
  const fullLoss = input.disputeLost || (charged > 0 && refunded >= charged)
  if (input.policy === "none") return 0
  if (input.policy === "full_on_full_refund") return fullLoss ? paid : 0
  if (
    input.policy === "proportional_after_vesting" &&
    input.vestedAt &&
    input.eventAt &&
    input.eventAt.getTime() >= input.vestedAt.getTime()
  ) {
    return 0
  }
  // `proportional`, and `proportional_after_vesting` before the override is vested.
  if (fullLoss) return paid
  if (charged <= 0) return 0
  // Floor: the sponsor is never asked for a cent the refund did not cause.
  return Math.min(paid, Math.floor((paid * refunded) / charged))
}

export function planLegionOverrideRecovery(input: LegionRecoveryInput): LegionRecoveryPlan {
  const base = { orderId: input.orderId, policy: input.policy }
  const paid = int(input.paidCents)
  const already = int(input.alreadyRecoveredCents)
  const min = input.minReversalCents === undefined ? 50 : int(input.minReversalCents)
  const none = (reason: LegionRecoveryPlan["reason"], targetCents = 0, extra: Partial<LegionRecoveryPlan> = {}) => ({
    ...base,
    targetCents,
    reverseCents: 0,
    deferredCents: 0,
    overRecoveredCents: 0,
    idempotencyKey: null,
    reason,
    ...extra,
  })

  if (input.policy === "none") return none("policy_none")
  if (paid === 0) return none("nothing_paid")

  const vested =
    input.policy === "proportional_after_vesting" &&
    !!input.vestedAt &&
    !!input.eventAt &&
    input.eventAt.getTime() >= input.vestedAt.getTime()
  const target = Math.min(paid, legionRecoveryTargetCents(input))
  if (target === 0 && already === 0) return none(vested ? "vested" : "no_loss")
  if (already > target) return none("over_recovered", target, { overRecoveredCents: already - target })
  const owed = target - already
  if (owed === 0) return none("already_recovered", target)
  // The whole remainder of a full loss is always sent, whatever the minimum (nothing larger will ever come).
  const isFinal = target === paid
  if (owed < min && !isFinal) return none("below_minimum", target, { deferredCents: owed })
  return {
    ...base,
    targetCents: target,
    reverseCents: owed,
    deferredCents: 0,
    overRecoveredCents: 0,
    idempotencyKey: `legion_recover_${input.orderId}_${target}`,
    reason: "recover",
  }
}

/**
 * Decision support: for ONE order, what each candidate policy would take back now. Feeds a read-only report so the
 * owner can choose on real numbers (how much money each policy recovers, how many sponsors it touches).
 */
export function compareLegionRecoveryPolicies(
  input: Omit<LegionRecoveryInput, "policy">,
): Record<LegionRecoveryPolicy, LegionRecoveryPlan> {
  const out = {} as Record<LegionRecoveryPolicy, LegionRecoveryPlan>
  for (const policy of LEGION_RECOVERY_POLICIES) out[policy] = planLegionOverrideRecovery({ ...input, policy })
  return out
}
