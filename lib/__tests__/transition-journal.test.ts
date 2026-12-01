import { describe, expect, it } from "vitest"

import { simulateOrderRaces, summarizeRaceFindings } from "@/lib/orders/race-simulation"
import { auditJournal, checkMoneyStateCoherence, explainOrder, type JournalEntry } from "@/lib/orders/transition-journal"

const P = (status: string, paymentSettlementStatus: string) => ({ status, paymentSettlementStatus })
let n = 0
const entry = (over: Partial<JournalEntry>): JournalEntry => ({
  seq: ++n,
  orderId: "o1",
  writer: "w",
  eventKey: `k${n}`,
  event: { type: "shipped" },
  before: P("paid", "PAID"),
  after: P("shipped", "PAID"),
  outcome: "write",
  ...over,
})
const kinds = (fs: ReturnType<typeof auditJournal>) => fs.map((f) => `${f.severity}:${f.kind}`).sort()

describe("auditJournal — each detection, on a hand-written journal", () => {
  it("a clean history has no finding", () => {
    n = 0
    const j = [
      entry({ event: { type: "fulfilment_started" }, before: P("paid", "PAID"), after: P("preparing", "PAID") }),
      entry({ before: P("preparing", "PAID"), after: P("shipped", "PAID") }),
    ]
    expect(auditJournal(j, { initial: new Map([["o1", P("paid", "PAID")]]), final: new Map([["o1", P("shipped", "PAID")]]) })).toEqual([])
  })

  it("refused transition (shipment on a closed order) → warning, goods may have left", () => {
    const f = auditJournal([entry({ before: P("refunded", "PAID"), after: P("refunded", "PAID"), outcome: "refuse" })])
    expect(kinds(f)).toEqual(["warning:refused"])
    expect(f[0]!.explanation).toContain("recall")
  })

  it("invisible transition: the order changed between two entries", () => {
    const f = auditJournal([
      entry({ event: { type: "fulfilment_started" }, before: P("paid", "PAID"), after: P("preparing", "PAID") }),
      entry({ before: P("disputed", "PAID"), after: P("disputed", "PAID"), outcome: "noop" }),
    ])
    expect(kinds(f)).toEqual(["warning:invisible_transition"])
  })

  it("event/state divergence: a writer applied 'shipped' over 'disputed' (the #68 gap 1)", () => {
    const f = auditJournal([entry({ before: P("disputed", "PAID"), after: P("shipped", "PAID") })])
    expect(kinds(f)).toEqual(["critical:event_state_divergence"])
  })

  it("refused event that still changed the state → critical divergence + regression (closed re-opened)", () => {
    const f = auditJournal([entry({ before: P("refunded", "PAID"), after: P("shipped", "PAID") })])
    expect(kinds(f)).toEqual(["critical:event_state_divergence", "critical:impossible_regression", "warning:refused"])
  })

  it("financial incoherence: a fulfilment event changed the settlement; settlement back from a refund state", () => {
    expect(kinds(auditJournal([entry({ before: P("paid", "PAID"), after: P("shipped", "SETTLED") })]))).toContain("critical:financial_incoherence")
    expect(kinds(auditJournal([entry({ event: { type: "transfers_settled" }, before: P("paid", "PARTIALLY_REFUNDED"), after: P("paid", "SETTLED") })]))).toContain(
      "critical:financial_incoherence",
    )
  })

  it("incomplete history: does not start at the known initial state / not end at the known final state", () => {
    const j = [entry({ before: P("paid", "PAID"), after: P("shipped", "PAID") })]
    const f = auditJournal(j, { initial: new Map([["o1", P("pending", "PENDING")]]), final: new Map([["o1", P("refunded", "REFUNDED")]]) })
    expect(kinds(f)).toEqual(["warning:incomplete_history", "warning:incomplete_history"])
  })

  it("duplicate event: one source event changed the order twice; a harmless repeat is 'absorbed'", () => {
    const twice = auditJournal([
      entry({ eventKey: "wh1", before: P("paid", "PAID"), after: P("shipped", "PAID") }),
      entry({ eventKey: "wh1", event: { type: "delivery_confirmed" }, before: P("shipped", "PAID"), after: P("completed", "PAID") }),
    ])
    expect(kinds(twice)).toContain("critical:duplicate_event")
    const absorbed = auditJournal([
      entry({ eventKey: "wh2", before: P("paid", "PAID"), after: P("shipped", "PAID") }),
      entry({ eventKey: "wh2", before: P("shipped", "PAID"), after: P("shipped", "PAID"), outcome: "noop" }),
    ])
    expect(kinds(absorbed)).toEqual(["info:duplicate_absorbed"])
  })

  it("impossible regression found on an INVISIBLE step too (closed order re-opened by a writer that does not journal)", () => {
    const f = auditJournal([
      entry({ event: { type: "cancelled" }, before: P("paid", "PAID"), after: P("refunded", "PAID") }),
      entry({ before: P("shipped", "PAID"), after: P("shipped", "PAID"), outcome: "noop" }),
    ])
    expect(kinds(f)).toContain("critical:impossible_regression")
    expect(kinds(f)).toContain("warning:invisible_transition")
  })

  it("explainOrder gives a readable line per step and the findings", () => {
    const lines = explainOrder([entry({ eventKey: "wh9", before: P("disputed", "PAID"), after: P("shipped", "PAID") })], "o1")
    expect(lines[0]).toMatch(/shipped \(wh9\) · disputed\/PAID → shipped\/PAID/)
    expect(lines[1]).toMatch(/critical event_state_divergence/)
  })
})

describe("checkMoneyStateCoherence — the join with the money simulator (#65) / the ledger", () => {
  it("fully refunded money on an open order: payouts could still be released", () => {
    const f = checkMoneyStateCoherence("o1", P("shipped", "PAID"), { totalCents: 1000, refundedCents: 1000, transfersOutCents: 0, clawbackPending: false })
    expect(f.map((x) => x.severity)).toEqual(["critical"])
  })
  it("coherent states give nothing", () => {
    expect(checkMoneyStateCoherence("o1", P("refunded", "REFUNDED"), { totalCents: 1000, refundedCents: 1000, transfersOutCents: 0, clawbackPending: false })).toEqual([])
    expect(checkMoneyStateCoherence("o1", P("shipped", "PAID"), { totalCents: 1000, refundedCents: 0, transfersOutCents: 700, clawbackPending: false })).toEqual([])
  })
  it("money out on a never-paid order; clawback pending not reflected", () => {
    expect(checkMoneyStateCoherence("o1", P("pending", "PENDING"), { totalCents: 1000, refundedCents: 0, transfersOutCents: 10, clawbackPending: false })).toHaveLength(1)
    expect(checkMoneyStateCoherence("o1", P("paid", "PAID"), { totalCents: 1000, refundedCents: 500, transfersOutCents: 0, clawbackPending: true })).toHaveLength(2)
  })
})

describe("race simulator — the real guarded writer under seeded interleavings", () => {
  it("deterministic: same seed → same journal and findings", async () => {
    const a = await simulateOrderRaces({ seed: 7, orders: 20, journalMoneyWriters: true })
    const b = await simulateOrderRaces({ seed: 7, orders: 20, journalMoneyWriters: true })
    expect(JSON.stringify(b.journal)).toBe(JSON.stringify(a.journal))
    expect(b.findings).toEqual(a.findings)
  })

  it("GUARDED over 30 seeds × 40 orders: no critical finding, never more than one e-mail per order", async () => {
    const crit: string[] = []
    let dup = 0
    let refused = 0
    for (let seed = 1; seed <= 30; seed++) {
      const res = await simulateOrderRaces({ seed, orders: 40, mode: "guarded", journalMoneyWriters: true })
      crit.push(...res.findings.filter((f) => f.severity === "critical").map((f) => `seed ${seed} ${f.orderId}: ${f.explanation}`))
      dup += res.duplicateEmails
      refused += res.findings.filter((f) => f.kind === "refused").length
    }
    expect(crit).toEqual([])
    expect(dup).toBe(0)
    expect(refused).toBeGreaterThan(0) // the races did happen
  }, 60_000)

  it("LEGACY (pre-#68 writer) on the same seeds: closed orders re-opened, disputes overwritten, duplicate e-mails — all caught", async () => {
    const all: Record<string, number> = {}
    let dup = 0
    for (let seed = 1; seed <= 30; seed++) {
      const res = await simulateOrderRaces({ seed, orders: 40, mode: "legacy", journalMoneyWriters: true })
      for (const [k, v] of Object.entries(summarizeRaceFindings(res.findings))) all[k] = (all[k] ?? 0) + v
      dup += res.duplicateEmails
    }
    expect(all["critical:impossible_regression"] ?? 0).toBeGreaterThan(0)
    expect(all["critical:event_state_divergence"] ?? 0).toBeGreaterThan(0)
    expect(dup).toBeGreaterThan(0)
  }, 60_000)

  it("money writers that do not journal (today) appear as invisible transitions — the step-5 gap made measurable", async () => {
    const res = await simulateOrderRaces({ seed: 3, orders: 40, mode: "guarded" })
    expect(res.findings.some((f) => f.kind === "invisible_transition" || f.kind === "incomplete_history")).toBe(true)
    expect(res.findings.filter((f) => f.severity === "critical")).toEqual([])
  })
})
