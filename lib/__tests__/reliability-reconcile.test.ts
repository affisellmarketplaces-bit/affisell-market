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
