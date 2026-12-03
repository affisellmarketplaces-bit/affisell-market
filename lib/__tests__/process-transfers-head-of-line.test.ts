import { describe, expect, it, vi } from "vitest"

/**
 * Head-of-line blocking (production runs since 28/11/2026: `processed 0, held 50` every time). The job used to read the
 * 50 OLDEST pending attempts; held ones stay PENDING, so newer eligible attempts were never reached by the cron.
 */
const rows = vi.hoisted(() => ({ list: [] as Array<{ id: string; createdAt: Date }> }))
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn() }))
vi.mock("@/lib/stripe-webhook-observability", () => ({ logStripeWebhookInfo: vi.fn(), logStripeWebhookError: vi.fn() }))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    transferAttempt: {
      // Emulates the keyset query (createdAt, id) > cursor, ascending, `take`.
      findMany: vi.fn(async (args: { where: { OR?: Array<Record<string, { gt?: unknown } | unknown>> }; take: number }) => {
        let list = [...rows.list].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
        const or = args.where.OR
        if (or) {
          const gt = (or[0]!.createdAt as { gt: Date }).gt
          const sameId = (or[1]!.id as { gt: string }).gt
          list = list.filter((r) => r.createdAt > gt || (r.createdAt.getTime() === gt.getTime() && r.id > sameId))
        }
        return list.slice(0, args.take)
      }),
    },
    order: { findMany: async () => [] },
    user: { updateMany: async () => ({}) },
  },
}))

import { runProcessTransfersJob, TRANSFER_JOB_MAX_ACTED, TRANSFER_JOB_SCAN_CAP } from "@/lib/transfers/process-transfers"

// The payout gate (lib/finance/payout-gate.ts) has its own tests; here it lets every run through.
vi.mock("@/lib/finance/payout-gate.server", () => ({
  evaluatePayoutGateForRun: async () => ({ mode: "observe", verdict: "PASS", allowed: true, generatedAt: null, reasons: [], alert: false }),
}))

const make = (n: number, start = 0) =>
  Array.from({ length: n }, (_, i) => ({ id: `att_${String(start + i).padStart(4, "0")}`, createdAt: new Date(1_700_000_000_000 + (start + i) * 1000) }))

describe("process-transfers — no head-of-line blocking", () => {
  it("50 old HELD attempts no longer hide the eligible ones behind them", async () => {
    rows.list = make(60)
    const seen: string[] = []
    const r = await runProcessTransfersJob({
      processOne: async (id) => {
        seen.push(id)
        return Number(id.slice(4)) < 50 ? "held" : "success"
      },
    })
    expect(r).toMatchObject({ held: 50, success: 10, processed: 10, scanned: 60 })
    expect(seen.at(-1)).toBe("att_0059")
  })

  it("still at most 50 attempts reach Stripe per run (success + failed), then it stops", async () => {
    rows.list = make(200)
    let calls = 0
    const r = await runProcessTransfersJob({ processOne: async () => (++calls, "success") })
    expect(r.processed).toBe(TRANSFER_JOB_MAX_ACTED)
    expect(calls).toBe(TRANSFER_JOB_MAX_ACTED)
  })

  it("an all-held queue is scanned at most up to the cap, each row once (no infinite loop, no re-read)", async () => {
    rows.list = make(1500)
    const seen = new Set<string>()
    let dup = false
    const r = await runProcessTransfersJob({
      processOne: async (id) => {
        if (seen.has(id)) dup = true
        seen.add(id)
        return "held"
      },
    })
    expect(dup).toBe(false)
    expect(r.scanned).toBe(TRANSFER_JOB_SCAN_CAP)
    expect(r.processed).toBe(0)
  })

  it("same createdAt for many rows: the id tie-break visits each exactly once", async () => {
    const t = new Date(1_700_000_000_000)
    rows.list = Array.from({ length: 120 }, (_, i) => ({ id: `att_${String(i).padStart(4, "0")}`, createdAt: t }))
    const seen: string[] = []
    await runProcessTransfersJob({ processOne: async (id) => (seen.push(id), "held") })
    expect(new Set(seen).size).toBe(120)
    expect(seen.length).toBe(120)
  })
})
