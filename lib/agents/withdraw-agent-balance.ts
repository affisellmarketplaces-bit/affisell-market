import Stripe from "stripe"

import { AGENT_MIN_WITHDRAW_CENTS } from "@/lib/agents/agent-payout-shared"
import { assertConnectTransfersActive } from "@/lib/stripe-connect-transfer"
import { prisma } from "@/lib/prisma"
import { getStripeClient } from "@/lib/stripe"
import { isStripeProvenNotCreated } from "@/lib/stripe-proven-not-created"

export type WithdrawAgentBalanceResult =
  | {
      ok: true
      amountCents: number
      ledgerEntryId: string
      stripeTransferId: string
      idempotent?: boolean
    }
  | { ok: false; error: string }

/**
 * The shared money-path rule (A's review of #79, R1, lib/stripe-proven-not-created.ts): a 409, an idempotency error,
 * a 5xx or a network error is NEVER a proof that no transfer exists.
 */
export function isDefiniteTransferRejection(error: unknown): boolean {
  return isStripeProvenNotCreated(error)
}

async function reverseWithdrawDebit(args: {
  agentId: string
  ledgerEntryId: string
  amountCents: number
  reason: string
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    // Atomic increment, and the ledger's balanceAfter is read from the row we just wrote (never a stale copy).
    const row = await tx.sourcingAgent.update({
      where: { id: args.agentId },
      data: { balanceCents: { increment: args.amountCents } },
      select: { balanceCents: true },
    })
    await tx.agentLedgerEntry.create({
      data: {
        agentId: args.agentId,
        type: "CREDIT",
        amountCents: args.amountCents,
        balanceAfterCents: row.balanceCents,
        note: `Annulation retrait — ${args.reason}`,
        idempotencyKey: `withdraw-reversal:${args.ledgerEntryId}`,
      },
    })
  })
}

/**
 * Transfer agent balance to Stripe Connect account — idempotent via idempotencyKey.
 */
export async function withdrawAgentBalance(args: {
  agentId: string
  userId: string
  idempotencyKey: string
  amountCents?: number
}): Promise<WithdrawAgentBalanceResult> {
  const idempotencyKey = args.idempotencyKey.trim()
  if (!idempotencyKey) {
    return { ok: false, error: "missing_idempotency_key" }
  }

  const existing = await prisma.agentLedgerEntry.findUnique({
    where: { idempotencyKey },
    select: { id: true, amountCents: true, stripeTransferId: true, type: true },
  })
  if (existing?.type === "DEBIT" && existing.stripeTransferId) {
    console.log("[agent-withdraw]", {
      agentId: args.agentId,
      ledgerEntryId: existing.id,
      result: "idempotent",
    })
    return {
      ok: true,
      amountCents: existing.amountCents,
      ledgerEntryId: existing.id,
      stripeTransferId: existing.stripeTransferId,
      idempotent: true,
    }
  }
  if (existing) {
    // Same key, debit recorded but no transfer id: a first call is in flight, or ended "uncertain". Never debit
    // again under this key; a person settles it from Stripe (transfer metadata.ledgerEntryId).
    return { ok: false, error: "withdraw_in_progress" }
  }

  const [user, agent] = await Promise.all([
    prisma.user.findUnique({
      where: { id: args.userId },
      select: { stripeAccountId: true, stripeOnboardedAt: true },
    }),
    prisma.sourcingAgent.findUnique({
      where: { id: args.agentId },
      select: { balanceCents: true, status: true },
    }),
  ])

  if (!agent) {
    return { ok: false, error: "agent_not_found" }
  }
  if (agent.status !== "ACTIVE") {
    return { ok: false, error: "agent_not_active" }
  }
  if (!user?.stripeAccountId || !user.stripeOnboardedAt) {
    return { ok: false, error: "connect_required" }
  }

  const amountCents = args.amountCents ?? agent.balanceCents
  if (amountCents < AGENT_MIN_WITHDRAW_CENTS) {
    return { ok: false, error: "below_minimum" }
  }
  if (amountCents > agent.balanceCents) {
    return { ok: false, error: "insufficient_balance" }
  }

  let debitResult: { ok: true; ledgerEntryId: string } | { ok: false; error: string }
  try {
    debitResult = await prisma.$transaction(async (tx) => {
    // ONE conditional, atomic decrement. The old read-then-write (findUnique, then `balanceCents: next`) let two
    // concurrent withdrawals both see the full balance and both pay it out, and overwrote a mission credit landing
    // in between (proof: scripts/sql/test-agent-balance-race.ts). The row lock taken by this UPDATE serialises
    // concurrent withdrawals and credits; the `gte` re-check happens AFTER the lock is obtained.
    const debited = await tx.sourcingAgent.updateMany({
      where: { id: args.agentId, balanceCents: { gte: amountCents } },
      data: { balanceCents: { decrement: amountCents } },
    })
    if (debited.count !== 1) {
      return { ok: false as const, error: "insufficient_balance" }
    }
    const after = await tx.sourcingAgent.findUnique({
      where: { id: args.agentId },
      select: { balanceCents: true },
    })
    const nextBalance = after?.balanceCents ?? 0
    const entry = await tx.agentLedgerEntry.create({
      data: {
        agentId: args.agentId,
        type: "DEBIT",
        amountCents,
        balanceAfterCents: nextBalance,
        note: "Retrait Stripe Connect",
        idempotencyKey,
      },
      select: { id: true },
    })
    return { ok: true as const, ledgerEntryId: entry.id }
  })
  } catch (e) {
    // A's review R4: two concurrent calls with the SAME client key both pass the `existing` pre-check; the second hits
    // the unique idempotencyKey and its transaction (decrement included) rolls back — no double debit. Answer it as
    // "in progress" instead of a 500.
    if ((e as { code?: unknown } | null)?.code === "P2002") return { ok: false, error: "withdraw_in_progress" }
    throw e
  }

  if (!debitResult.ok) {
    return debitResult
  }

  const stripe = getStripeClient()
  let transferRequested = false
  try {
    await assertConnectTransfersActive(user.stripeAccountId)
    transferRequested = true
    const transfer = await stripe.transfers.create(
      {
        amount: amountCents,
        currency: "eur",
        destination: user.stripeAccountId,
        metadata: {
          agentId: args.agentId,
          ledgerEntryId: debitResult.ledgerEntryId,
          role: "agent",
        },
      },
      { idempotencyKey: `agent_withdraw_${debitResult.ledgerEntryId}` }
    )

    await prisma.agentLedgerEntry.update({
      where: { id: debitResult.ledgerEntryId },
      data: { stripeTransferId: transfer.id },
    })

    console.log("[agent-withdraw]", {
      agentId: args.agentId,
      amountCents,
      ledgerEntryId: debitResult.ledgerEntryId,
      stripeTransferId: transfer.id,
      result: "transferred",
    })

    return {
      ok: true,
      amountCents,
      ledgerEntryId: debitResult.ledgerEntryId,
      stripeTransferId: transfer.id,
    }
  } catch (error) {
    const reason =
      error instanceof Stripe.errors.StripeError ? error.code ?? error.message : "stripe_error"
    if (transferRequested && !isDefiniteTransferRejection(error)) {
      // The transfer MAY exist at Stripe. Keep the debit (no money given back), leave stripeTransferId empty and
      // let a person check Stripe (transfer metadata.ledgerEntryId) before reversing anything by hand.
      console.error("[agent-withdraw]", {
        agentId: args.agentId,
        ledgerEntryId: debitResult.ledgerEntryId,
        error: reason,
        result: "uncertain_kept_debited",
      })
      return { ok: false, error: "stripe_transfer_uncertain" }
    }
    await reverseWithdrawDebit({
      agentId: args.agentId,
      ledgerEntryId: debitResult.ledgerEntryId,
      amountCents,
      reason,
    })
    console.error("[agent-withdraw]", {
      agentId: args.agentId,
      ledgerEntryId: debitResult.ledgerEntryId,
      error: reason,
      result: "reversed",
    })
    return { ok: false, error: "stripe_transfer_failed" }
  }
}
