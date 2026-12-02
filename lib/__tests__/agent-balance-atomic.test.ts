import Stripe from "stripe"
import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({
  balance: 10_000,
  ledger: [] as Array<{ id: string; type: string; amountCents: number; balanceAfterCents: number; idempotencyKey?: string; stripeTransferId?: string }>,
  transfer: vi.fn(),
  calls: [] as string[],
}))

vi.mock("@/lib/prisma", () => {
  const sourcingAgent = {
    findUnique: vi.fn(async () => ({ balanceCents: state.balance, status: "ACTIVE" })),
    updateMany: vi.fn(async (args: { where: { balanceCents?: { gte: number } }; data: { balanceCents: { decrement?: number; increment?: number } } }) => {
      state.calls.push("updateMany")
      const gte = args.where.balanceCents?.gte
      if (gte !== undefined && state.balance < gte) return { count: 0 }
      state.balance += args.data.balanceCents.increment ?? -(args.data.balanceCents.decrement ?? 0)
      return { count: 1 }
    }),
    update: vi.fn(async (args: { data: { balanceCents: number | { increment: number } } }) => {
      const b = args.data.balanceCents
      if (typeof b === "number") throw new Error("absolute balance write is forbidden")
      state.balance += b.increment
      return { balanceCents: state.balance }
    }),
  }
  const agentLedgerEntry = {
    findUnique: vi.fn(async (args: { where: { idempotencyKey?: string } }) =>
      state.ledger.find((e) => e.idempotencyKey === args.where.idempotencyKey) ?? null
    ),
    create: vi.fn(async (args: { data: Omit<(typeof state.ledger)[number], "id"> }) => {
      const e = { id: `le_${state.ledger.length + 1}`, ...args.data }
      state.ledger.push(e)
      return { id: e.id }
    }),
    update: vi.fn(async (args: { where: { id: string }; data: { stripeTransferId: string } }) => {
      const e = state.ledger.find((x) => x.id === args.where.id)!
      e.stripeTransferId = args.data.stripeTransferId
      return e
    }),
  }
  const user = { findUnique: vi.fn(async () => ({ stripeAccountId: "acct_1", stripeOnboardedAt: new Date() })) }
  const prisma = { sourcingAgent, agentLedgerEntry, user, $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma) }
  return { prisma }
})
vi.mock("@/lib/stripe-connect-transfer", () => ({ assertConnectTransfersActive: vi.fn(async () => ({})) }))
vi.mock("@/lib/stripe", () => ({ getStripeClient: () => ({ transfers: { create: state.transfer } }) }))

import { isDefiniteTransferRejection, withdrawAgentBalance } from "@/lib/agents/withdraw-agent-balance"

const run = (key: string, amountCents?: number) =>
  withdrawAgentBalance({ agentId: "ag_1", userId: "u_1", idempotencyKey: key, amountCents })

beforeEach(() => {
  state.balance = 10_000
  state.ledger = []
  state.calls = []
  state.transfer.mockReset()
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "error").mockImplementation(() => {})
})

describe("agent withdraw — atomic debit", () => {
  it("debits with a conditional decrement, never an absolute write", async () => {
    state.transfer.mockResolvedValue({ id: "tr_1" })
    const r = await run("k1")
    expect(r).toMatchObject({ ok: true, amountCents: 10_000, stripeTransferId: "tr_1" })
    expect(state.balance).toBe(0)
    expect(state.calls).toEqual(["updateMany"])
    expect(state.ledger[0]).toMatchObject({ type: "DEBIT", balanceAfterCents: 0 })
  })

  it("refuses when the balance dropped between the pre-check and the debit (concurrent withdrawal)", async () => {
    state.transfer.mockResolvedValue({ id: "tr_x" })
    const { prisma } = await import("@/lib/prisma")
    const original = prisma.sourcingAgent.updateMany
    vi.mocked(original).mockImplementationOnce((async () => ({ count: 0 })) as never)
    const r = await run("k2")
    expect(r).toEqual({ ok: false, error: "insufficient_balance" })
    expect(state.transfer).not.toHaveBeenCalled()
  })

  it("a definite Stripe rejection gives the money back (atomic increment, balanceAfter read from the row)", async () => {
    state.transfer.mockRejectedValue(new Stripe.errors.StripeInvalidRequestError({ message: "no", type: "invalid_request_error", statusCode: 400 } as never))
    const r = await run("k3")
    expect(r).toEqual({ ok: false, error: "stripe_transfer_failed" })
    expect(state.balance).toBe(10_000)
    expect(state.ledger.map((e) => e.type)).toEqual(["DEBIT", "CREDIT"])
    expect(state.ledger[1].balanceAfterCents).toBe(10_000)
  })

  it("an AMBIGUOUS failure (connection / 5xx / DB after transfer) keeps the debit: no second payout possible", async () => {
    state.transfer.mockRejectedValue(new Stripe.errors.StripeConnectionError({ message: "reset", type: "api_error" }))
    const r = await run("k4")
    expect(r).toEqual({ ok: false, error: "stripe_transfer_uncertain" })
    expect(state.balance).toBe(0)
    expect(state.ledger.map((e) => e.type)).toEqual(["DEBIT"])
    // a new attempt with another key finds nothing to withdraw
    expect(await run("k5")).toEqual({ ok: false, error: "below_minimum" })
  })

  it("same key while the first debit has no transfer id → withdraw_in_progress, no second debit", async () => {
    state.ledger.push({ id: "le_9", type: "DEBIT", amountCents: 5000, balanceAfterCents: 5000, idempotencyKey: "k6" })
    state.balance = 5000
    expect(await run("k6")).toEqual({ ok: false, error: "withdraw_in_progress" })
    expect(state.balance).toBe(5000)
    expect(state.transfer).not.toHaveBeenCalled()
  })

  it("transfer SUCCEEDED but recording its id failed (DB down) → debit kept, never reversed (the money left)", async () => {
    state.transfer.mockResolvedValue({ id: "tr_ok" })
    const { prisma } = await import("@/lib/prisma")
    vi.mocked(prisma.agentLedgerEntry.update).mockImplementationOnce((async () => {
      throw new Error("db down")
    }) as never)
    const r = await run("k7")
    expect(r).toEqual({ ok: false, error: "stripe_transfer_uncertain" })
    expect(state.balance).toBe(0)
    expect(state.ledger.map((e) => e.type)).toEqual(["DEBIT"])
    // the same key again: in progress, no second transfer
    expect(await run("k7")).toEqual({ ok: false, error: "withdraw_in_progress" })
    expect(state.transfer).toHaveBeenCalledTimes(1)
  })

  it("the Connect pre-check fails BEFORE any transfer → certain: the money is given back", async () => {
    const { assertConnectTransfersActive } = await import("@/lib/stripe-connect-transfer")
    vi.mocked(assertConnectTransfersActive).mockRejectedValueOnce(new Error("AFFILIATE_ONBOARDING_REQUIRED:acct_1"))
    const r = await run("k8")
    expect(r).toEqual({ ok: false, error: "stripe_transfer_failed" })
    expect(state.transfer).not.toHaveBeenCalled()
    expect(state.balance).toBe(10_000)
  })

  it("classifies Stripe errors with the shared rule (A's R1): a 409 or an idempotency error is NOT a proof", () => {
    const mk = (C: typeof Stripe.errors.StripeError, statusCode?: number) =>
      new C({ message: "x", type: "api_error", statusCode } as never)
    expect(isDefiniteTransferRejection(mk(Stripe.errors.StripeInvalidRequestError, 400))).toBe(true)
    expect(isDefiniteTransferRejection(mk(Stripe.errors.StripePermissionError, 403))).toBe(true)
    expect(isDefiniteTransferRejection(mk(Stripe.errors.StripeRateLimitError, 429))).toBe(true)
    expect(isDefiniteTransferRejection(mk(Stripe.errors.StripeInvalidRequestError, 409))).toBe(false)
    expect(isDefiniteTransferRejection(mk(Stripe.errors.StripeIdempotencyError, 400))).toBe(false)
    expect(isDefiniteTransferRejection(mk(Stripe.errors.StripeInvalidRequestError))).toBe(false) // no status = no proof
    expect(isDefiniteTransferRejection(mk(Stripe.errors.StripeAPIError, 500))).toBe(false)
    expect(isDefiniteTransferRejection(mk(Stripe.errors.StripeConnectionError))).toBe(false)
    expect(isDefiniteTransferRejection(new Error("db down"))).toBe(false)
  })

  it("a 409 from transfers.create keeps the debit (the transfer may exist) — before R1 it gave the money back", async () => {
    state.transfer.mockRejectedValue(new Stripe.errors.StripeInvalidRequestError({ message: "conflict", type: "invalid_request_error", statusCode: 409 } as never))
    expect(await run("k9")).toEqual({ ok: false, error: "stripe_transfer_uncertain" })
    expect(state.balance).toBe(0)
    expect(state.ledger.map((e) => e.type)).toEqual(["DEBIT"])
  })

  it("R4: same client key, concurrent — the unique-key violation (P2002) answers withdraw_in_progress, no 500", async () => {
    const { prisma } = await import("@/lib/prisma")
    vi.mocked(prisma.agentLedgerEntry.create).mockImplementationOnce((async () => {
      throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" })
    }) as never)
    expect(await run("k10")).toEqual({ ok: false, error: "withdraw_in_progress" })
    expect(state.transfer).not.toHaveBeenCalled()
  })
})
