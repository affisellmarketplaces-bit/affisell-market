import { beforeEach, describe, expect, it, vi } from "vitest"

/** The payout gate refuses BEFORE any write on per-call paths: an agent's balance is never debited for a paused payout. */
const h = vi.hoisted(() => ({ allowed: true, transactions: 0, transfers: 0 }))

vi.mock("@/lib/finance/payout-gate.server", () => ({
  payoutGateForMoneyOut: vi.fn(async () => ({ mode: "enforce", verdict: h.allowed ? "PASS" : "BLOCK", allowed: h.allowed, generatedAt: null, reasons: h.allowed ? [] : ["webhook_subscription"], alert: false })),
  PayoutsPausedError: class extends Error {},
}))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    agentLedgerEntry: { findUnique: vi.fn(async () => null) },
    user: { findUnique: vi.fn(async () => ({ stripeAccountId: "acct_A", stripeOnboardedAt: new Date() })) },
    sourcingAgent: { findUnique: vi.fn(async () => ({ id: "ag_1", userId: "u_1", status: "ACTIVE", active: true, balanceCents: 50_000 })) },
    fulfillmentProvider: { findUnique: vi.fn(async () => ({ stripeConnectAccountId: "acct_P" })) },
    $transaction: vi.fn(async () => {
      h.transactions++
      return { ok: false, error: "insufficient_balance" }
    }),
  },
}))
vi.mock("@/lib/stripe", () => ({ getStripeClient: () => ({ transfers: { create: vi.fn(async () => (h.transfers++, { id: "tr_1" })) } }) }))

describe("payout gate on per-call paths — refused before any write", () => {
  beforeEach(() => {
    h.allowed = true
    h.transactions = 0
    h.transfers = 0
  })

  it("agent withdrawal: BLOCK → payouts_paused, no debit transaction, no transfer", async () => {
    h.allowed = false
    const { withdrawAgentBalance } = await import("@/lib/agents/withdraw-agent-balance")
    const r = await withdrawAgentBalance({ agentId: "ag_1", userId: "u_1", idempotencyKey: "k1", amountCents: 20_000 })
    expect(r).toMatchObject({ ok: false, error: "payouts_paused" })
    expect(h.transactions).toBe(0)
    expect(h.transfers).toBe(0)
  })

  it("agent withdrawal: allowed → reaches the debit transaction as before", async () => {
    const { withdrawAgentBalance } = await import("@/lib/agents/withdraw-agent-balance")
    await withdrawAgentBalance({ agentId: "ag_1", userId: "u_1", idempotencyKey: "k2", amountCents: 20_000 })
    expect(h.transactions).toBe(1)
  })

  it("auto-order supplier payment: BLOCK → payouts_paused, no transfer", async () => {
    h.allowed = false
    process.env.AUTO_ORDER_ENABLE_STRIPE_TRANSFERS = "true"
    const { executeSupplierPayment } = await import("@/lib/auto-order/payment/index")
    const r = await executeSupplierPayment({
      method: "STRIPE_CONNECT",
      providerId: "p1",
      batchId: "b1",
      group: { totalCostCents: 1000 },
    } as unknown as Parameters<typeof executeSupplierPayment>[0])
    expect(r).toMatchObject({ ok: false, error: "payouts_paused" })
    expect(r.ok).toBe(false)
    expect(h.transfers).toBe(0)
  })
})
