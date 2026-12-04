import { describe, expect, it } from "vitest"

import { decideReconcileStep, needsOpsAlert, reconcileStateOf } from "@/lib/supplier-purchase/uncertain-reconciler"

/** Pure decision of the reconciler prototype (the SQL and the races: scripts/sql/test-uncertain-reconciler.ts). */
const T0 = new Date("2026-12-02T10:00:00.000Z")
const min = (m: number) => new Date(T0.getTime() + m * 60_000)
const claim = (error: string | null, updatedAt = T0) => ({ id: "order:o", channel: "autods", error, updatedAt })
const step = (error: string | null, lookup: Parameters<typeof decideReconcileStep>[0]["lookup"], now: Date) =>
  decideReconcileStep({ claim: claim(error), lookup, now, minAgeMs: 10 * 60_000, minAbsentGapMs: 30 * 60_000 })

describe("uncertain-purchase reconciler — decisions", () => {
  it("never concludes on a claim younger than the supplier's lag", () => {
    expect(step(null, { kind: "found", supplierOrderId: "S" }, min(5))).toEqual({ action: "wait", reason: "too_recent" })
  })
  it("found → placed; an empty id is not proof", () => {
    expect(step(null, { kind: "found", supplierOrderId: "S" }, min(11))).toEqual({ action: "mark_found", supplierOrderId: "S" })
    expect(step(null, { kind: "found", supplierOrderId: " " }, min(11))).toEqual({ action: "wait", reason: "lookup_error" })
  })
  it("absence needs TWO reads at least 30 min apart; an error never counts as absence", () => {
    expect(step(null, { kind: "absent" }, min(11))).toEqual({ action: "note_first_absence", at: min(11) })
    const once = `reconcile:absent_1@${min(11).toISOString()} | autods_http_408`
    expect(reconcileStateOf(once)).toBe("absent_once")
    expect(step(once, { kind: "absent" }, min(30))).toEqual({ action: "wait", reason: "absence_gap_not_elapsed" })
    expect(step(once, { kind: "absent" }, min(41))).toEqual({ action: "confirm_absence", at: min(41) })
    expect(step(once, { kind: "error", detail: "503" }, min(90))).toEqual({ action: "wait", reason: "lookup_error" })
  })
  it("a confirmed absence is final for the machine, but proof of the order still wins", () => {
    const done = `reconcile:confirmed_absent@${min(41).toISOString()} | x`
    expect(step(done, { kind: "absent" }, min(200))).toEqual({ action: "wait", reason: "already_confirmed_absent" })
    expect(step(done, { kind: "found", supplierOrderId: "S" }, min(200))).toEqual({ action: "mark_found", supplierOrderId: "S" })
  })
  it("ops alert after 2 h", () => {
    expect(needsOpsAlert(claim(null), min(119), 2 * 3600_000)).toBe(false)
    expect(needsOpsAlert(claim(null), min(120), 2 * 3600_000)).toBe(true)
  })
})

describe("W7 — combineLookups (every reference we may have sent)", () => {
  it("absent only when every candidate is absent; one id under several references is found; two ids or any error → error", async () => {
    const { combineLookups } = await import("@/lib/supplier-purchase/uncertain-reconciler")
    const A = { kind: "absent" as const }
    const F = (id: string) => ({ kind: "found" as const, supplierOrderId: id })
    expect(combineLookups([A, A])).toEqual(A)
    expect(combineLookups([A, F("CJ-1")])).toEqual(F("CJ-1"))
    expect(combineLookups([F("CJ-1"), F(" CJ-1 ")])).toEqual(F("CJ-1"))
    expect(combineLookups([F("CJ-1"), F("CJ-2")])).toEqual({ kind: "error", detail: "several_supplier_orders:CJ-1,CJ-2" })
    expect(combineLookups([F("CJ-1"), { kind: "error", detail: "503" }])).toEqual({ kind: "error", detail: "503" })
    expect(combineLookups([])).toEqual({ kind: "error", detail: "no_reference_to_search" })
  })
})
