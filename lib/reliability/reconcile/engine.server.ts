import { evaluateOrderMoneyInvariants, type MoneyInvariantViolation } from "@/lib/finance/money-invariants"
import { loadOrderMoneySnapshots } from "@/lib/finance/money-invariants.server"
import { diagnoseReliability } from "@/lib/reliability/diagnose"
import {
  AGENT_WITHDRAW_UNRESOLVED_MS,
  CLAIM_UNCERTAIN_ALERT_MS,
  findingAgentBalanceDrift,
  findingAgentWithdrawReversed,
  findingAgentWithdrawUnresolved,
  findingClaimOnClosedOrder,
  findingClaimUncertainOld,
  findingFullyRefundedSettlementOpen,
  findingRefundedWithoutRecord,
  findingSettlementClosedStatusOpen,
  findingStatusClosedSettlementOpen,
  findingStripeWebhookFailed,
  RECONCILE_SQL,
  SETTLEMENT_LAG_MS,
  sortFindings,
  STRIPE_RETRY_WINDOW_MS,
  type ReconcileFinding,
} from "@/lib/reliability/reconcile/checks"
import { readReliabilityHealth, type RawSqlClient } from "@/lib/reliability/reliability.server"

/**
 * READ-ONLY reconciliation engine. Runs every check, SELECT only (the report script also opens a server-enforced
 * read-only session). A check that cannot run is reported as `check_unavailable` — never silently skipped (no data ≠
 * no problem). Returns findings, most severe first. NOTHING is repaired.
 *
 * Transitions ↔ outbox (session A's journal, step 5) is not checked yet: the journal does not exist. Contract of the
 * future check (claude/contrat-outbox-inbox-session-b.md §6): every recorded transition whose effects need delivery
 * has its outbox rows (same `dedupeKey` scheme), and every outbox row of kind `order.*` points to a recorded transition.
 */
export type ReconcileOptions = { since: Date; now?: Date; checks?: readonly CheckName[] }

export const CHECK_NAMES = [
  "money_invariants",
  "status_vs_settlement",
  "refunds_vs_settlement",
  "stripe_webhooks",
  "supplier_claims",
  "delivery_health",
  "agent_withdrawals",
] as const
export type CheckName = (typeof CHECK_NAMES)[number]

function unavailable(check: CheckName, e: unknown): ReconcileFinding {
  return {
    code: "check_unavailable",
    domain: "engine",
    severity: "medium",
    refs: { check },
    explanation: "This check could not run, so its part of the data is NOT known to be consistent.",
    observed: e instanceof Error ? `${e.name}: ${e.message.slice(0, 160)}` : String(e).slice(0, 160),
    expected: "the check runs",
    proposedAction: "Fix the cause (schema not migrated, permission) and run the report again.",
    authorization: "ops",
  }
}

function fromMoney(v: MoneyInvariantViolation): ReconcileFinding {
  return {
    code: `money.${v.code}`,
    domain: "money",
    severity: v.severity,
    refs: { orderId: v.orderId, ...(v.role ? { role: v.role } : {}) },
    explanation: v.detail,
    observed: v.actualCents !== undefined ? `${v.actualCents} cents` : v.detail,
    expected: v.expectedCents !== undefined ? `≤ ${v.expectedCents} cents` : "the payout rules hold (lib/finance/money-invariants.ts)",
    proposedAction: "Run the payout preflight; no payout cycle until this order is understood. Repairs go through the ledger, never by editing rows.",
    authorization: "owner",
  }
}

async function tableExists(db: RawSqlClient, name: string): Promise<boolean> {
  const [r] = await db.$queryRawUnsafe<Array<{ exists: boolean }>>(RECONCILE_SQL.tableExists, `"${name}"`)
  return r?.exists === true
}

export async function runReconciliation(db: RawSqlClient, opts: ReconcileOptions): Promise<ReconcileFinding[]> {
  const now = opts.now ?? new Date()
  const want = new Set(opts.checks ?? CHECK_NAMES)
  const out: ReconcileFinding[] = []
  const run = async (name: CheckName, fn: () => Promise<ReconcileFinding[]>) => {
    if (!want.has(name)) return
    try {
      out.push(...(await fn()))
    } catch (e) {
      out.push(unavailable(name, e))
    }
  }

  await run("money_invariants", async () => {
    const fs: ReconcileFinding[] = []
    let afterId: string | undefined
    for (let page = 0; page < 200; page++) {
      const p = await loadOrderMoneySnapshots(db, { since: opts.since, afterId, limit: 500 })
      for (const snap of p.snapshots) fs.push(...evaluateOrderMoneyInvariants(snap).map(fromMoney))
      if (!p.nextAfterId) break
      afterId = p.nextAfterId
    }
    return fs
  })

  await run("status_vs_settlement", async () => {
    const lag = new Date(now.getTime() - SETTLEMENT_LAG_MS)
    const a = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(RECONCILE_SQL.statusClosedSettlementOpen, lag, opts.since)
    const b = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(RECONCILE_SQL.settlementClosedStatusOpen, opts.since)
    return [...a.map(findingStatusClosedSettlementOpen), ...b.map(findingSettlementClosedStatusOpen)]
  })

  await run("refunds_vs_settlement", async () => {
    const a = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(RECONCILE_SQL.refundedWithoutRecord, opts.since)
    const b = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(RECONCILE_SQL.fullyRefundedSettlementOpen, opts.since)
    return [...a.map(findingRefundedWithoutRecord), ...b.map(findingFullyRefundedSettlementOpen)]
  })

  await run("stripe_webhooks", async () => {
    const gaveUp = new Date(now.getTime() - STRIPE_RETRY_WINDOW_MS)
    const rows = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(RECONCILE_SQL.stripeWebhookFailed, gaveUp, opts.since)
    return rows.map(findingStripeWebhookFailed)
  })

  await run("supplier_claims", async () => {
    // The claim table exists only once #35's migration is applied: absent = nothing can have been bought through it.
    if (!(await tableExists(db, "SupplierPurchaseClaim"))) return []
    const closed = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(RECONCILE_SQL.claimsOnClosedOrders)
    const old = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
      RECONCILE_SQL.claimsUncertainOld,
      new Date(now.getTime() - CLAIM_UNCERTAIN_ALERT_MS),
    )
    return [...closed.map(findingClaimOnClosedOrder), ...old.map(findingClaimUncertainOld)]
  })

  await run("delivery_health", async () => {
    if (!(await tableExists(db, "Outbox")) || !(await tableExists(db, "WebhookInbox"))) return []
    return diagnoseReliability(await readReliabilityHealth(db)).map((f) => ({
      code: `delivery.${f.code}`,
      domain: "delivery" as const,
      severity: f.severity,
      refs: {},
      explanation: `${f.what}. Likely cause: ${f.likelyCause}. Impact: ${f.impact}.`,
      observed: f.what,
      expected: "no stuck, failed or dead delivery",
      proposedAction: f.action,
      authorization: "ops" as const,
    }))
  })

  await run("agent_withdrawals", async () => {
    if (!(await tableExists(db, "AgentLedgerEntry")) || !(await tableExists(db, "SourcingAgent"))) return []
    const unresolved = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
      RECONCILE_SQL.agentWithdrawUnresolved,
      new Date(now.getTime() - AGENT_WITHDRAW_UNRESOLVED_MS),
    )
    const reversed = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(RECONCILE_SQL.agentWithdrawReversed, opts.since)
    const drift = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(RECONCILE_SQL.agentBalanceDrift)
    return [
      ...unresolved.map(findingAgentWithdrawUnresolved),
      ...reversed.map(findingAgentWithdrawReversed),
      ...drift.map(findingAgentBalanceDrift),
    ]
  })

  return sortFindings(out)
}
