import { describe, expect, it } from "vitest"

import {
  findingClaimOnClosedOrder,
  reconcileExitCode,
  RECONCILE_SQL,
  sortFindings,
  type ReconcileFinding,
} from "@/lib/reliability/reconcile/checks"

/** Pure parts of the read-only reconciliation engine (the SQL is proven on PostgreSQL: scripts/sql/test-reconciliation.ts). */
const f = (severity: ReconcileFinding["severity"], code: string): ReconcileFinding => ({
  code,
  domain: "engine",
  severity,
  refs: {},
  explanation: "e",
  observed: "o",
  expected: "x",
  proposedAction: "p",
  authorization: "ops",
})

describe("reconciliation engine — pure", () => {
  it("every statement is a SELECT (the engine never writes)", () => {
    for (const [name, sql] of Object.entries(RECONCILE_SQL)) expect(sql.trimStart(), name).toMatch(/^SELECT\b/)
    for (const sql of Object.values(RECONCILE_SQL)) expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\b/i)
  })
  it("most severe first, stable", () => {
    expect(sortFindings([f("low", "a"), f("critical", "z"), f("high", "b")]).map((x) => x.severity)).toEqual(["critical", "high", "low"])
  })
  it("exit codes: 0 clean · 1 medium/low/info · 2 critical/high", () => {
    expect(reconcileExitCode([])).toBe(0)
    expect(reconcileExitCode([f("info", "a"), f("medium", "b")])).toBe(1)
    expect(reconcileExitCode([f("medium", "a"), f("high", "b")])).toBe(2)
  })
  it("a PAID supplier purchase on a closed order is critical and needs the owner", () => {
    const x = findingClaimOnClosedOrder({ id: "order:o", status: "uncertain", paidCents: 900, orderId: "o", orderStatus: "refunded", settlement: "REFUNDED", channel: "cj" })
    expect(x).toMatchObject({ code: "supplier_paid_on_closed_order", severity: "critical", authorization: "owner" })
    expect(JSON.stringify(x)).not.toMatch(/@/) // ids only, no personal data
  })
})

describe("step-5 seam: transition journal → outbox (contract for session A, aligned with A's key)", () => {
  const base = {
    orderId: "o1",
    event: "shipment_recorded",
    fromState: { status: "Paid", settlement: "paid" },
    toState: { status: "shipped", settlement: "PAID" },
    source: { provider: "AutoDS", eventId: "evt_1" },
  }
  it("A's key: from→to + source event; case-normalised; another source event is another fact", async () => {
    const { transitionKey } = await import("@/lib/reliability/transition-journal-contract")
    const a = transitionKey(base)
    expect(a).toBe("transition:o1:shipment_recorded:paid|PAID→shipped|PAID:autods:evt_1")
    expect(transitionKey({ ...base, fromState: { status: " paid", settlement: "PAID " } })).toBe(a)
    expect(transitionKey({ ...base, source: { provider: "autods", eventId: "evt_2" } })).not.toBe(a)
    // a refusal (to = from) of the same source event is distinct from an applied transition
    expect(transitionKey({ ...base, toState: base.fromState })).not.toBe(a)
  })
  it("a refusal or a replay enqueues nothing", async () => {
    const { effectsAllowed } = await import("@/lib/reliability/transition-journal-contract")
    expect(effectsAllowed({ outcome: "apply", created: true })).toBe(true)
    expect(effectsAllowed({ outcome: "apply", created: false })).toBe(false)
    expect(effectsAllowed({ outcome: "refuse", created: true })).toBe(false)
  })
  it("each effect gets dedupeKey = journal key + kind, aggregateKey = the order, ids-only payload", async () => {
    const { outboxEntryFor } = await import("@/lib/reliability/transition-journal-contract")
    const key = "transition:o1:shipment_recorded:paid|PAID→shipped|PAID:autods:evt_1"
    const e = outboxEntryFor({ key, orderId: "o1", event: "shipment_recorded", created: true, outcome: "apply" }, { kind: "email.order_shipped", payload: { trackingNumber: "T1" }, templateVersion: "v3" })
    expect(e).toEqual({
      kind: "email.order_shipped",
      dedupeKey: `${key}:email.order_shipped`,
      aggregateKey: "order:o1",
      payload: { orderId: "o1", transitionKey: key, trackingNumber: "T1" },
      templateVersion: "v3",
      notAfter: null,
    })
  })
})

describe("agent withdrawals (follow-up of #79)", () => {
  it("balance drift: ledger below zero (more withdrawn than earned) is critical; a lost credit is high; negative balance has its own code", async () => {
    const { findingAgentBalanceDrift } = await import("@/lib/reliability/reconcile/checks")
    expect(findingAgentBalanceDrift({ id: "a", balanceCents: 0, ledgerCents: -10000, entries: 3 })).toMatchObject({ code: "agent_balance_drift", severity: "critical", authorization: "owner" })
    expect(findingAgentBalanceDrift({ id: "a", balanceCents: 0, ledgerCents: 2500, entries: 3 })).toMatchObject({ code: "agent_balance_drift", severity: "high" })
    expect(findingAgentBalanceDrift({ id: "a", balanceCents: -100, ledgerCents: -100, entries: 2 })).toMatchObject({ code: "agent_balance_negative", severity: "critical" })
  })
  it("reversal: with a transfer id → paid AND reversed (critical, owner); without → check Stripe (medium, ops)", async () => {
    const { findingAgentWithdrawReversed } = await import("@/lib/reliability/reconcile/checks")
    expect(findingAgentWithdrawReversed({ id: "d", agentId: "a", amountCents: 5000, stripeTransferId: "tr_1", reversedAt: new Date() })).toMatchObject({ code: "agent_withdraw_paid_and_reversed", severity: "critical", authorization: "owner" })
    expect(findingAgentWithdrawReversed({ id: "d", agentId: "a", amountCents: 5000, stripeTransferId: null, reversedAt: new Date() })).toMatchObject({ code: "agent_withdraw_reversed_check_stripe", severity: "medium", authorization: "ops" })
  })
  it("an unresolved withdrawal is never retried: the action is a read-only Stripe lookup", async () => {
    const { findingAgentWithdrawUnresolved, RECONCILE_SQL } = await import("@/lib/reliability/reconcile/checks")
    const f = findingAgentWithdrawUnresolved({ id: "d", agentId: "a", amountCents: 5000, createdAt: new Date() })
    expect(f).toMatchObject({ code: "agent_withdraw_unresolved", severity: "high", refs: { ledgerEntryId: "d", agentId: "a" } })
    expect(f.proposedAction).toMatch(/metadata\.ledgerEntryId/)
    expect(f.proposedAction).toMatch(/Never call the withdrawal again/)
    for (const k of ["agentWithdrawUnresolved", "agentWithdrawReversed", "agentBalanceDrift"] as const) {
      expect(RECONCILE_SQL[k].trimStart()).toMatch(/^SELECT/)
      expect(RECONCILE_SQL[k]).not.toMatch(/\b(INSERT|UPDATE|DELETE|ALTER|DROP)\b/i)
    }
  })
})
