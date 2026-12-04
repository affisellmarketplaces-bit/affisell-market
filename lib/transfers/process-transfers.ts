import type { Prisma, TransferRole } from "@prisma/client"
import Stripe from "stripe"

import {
  checkTransferBudget,
  moneyGuardMode,
  orderChargedTotalCents,
  orderTransferCeilingCents,
  PAYOUT_EXCEEDS_LINE_ERROR,
} from "@/lib/money/split-guard"
import { evaluateTransferReleaseForRole } from "@/lib/order-transfer-gating"
import { hasOpenDisputeHold } from "@/lib/orders/dispute-hold.server"
import { verifyReleaseWithStripe } from "@/lib/transfers/stripe-release-check.server"
import {
  isOrderClosedForPayout,
  isOrderPayoutHeldForDispute,
  settlementAfterTransfersSucceeded,
} from "@/lib/orders/payment-state"
import {
  findExistingTransfers,
  payableAfterRefunds,
  type ExistingTransfer,
} from "@/lib/transfers/payable-after-refunds"
import {
  marketplaceRoleAlreadySettled,
  recordStripePayoutSettlement,
  supersedePendingTransferAttempt,
} from "@/lib/payout-settlement"
import { computeSplitStatusFromAttempts } from "@/lib/transfers/compute-split-status"
import { alertSplitTransferFailed } from "@/lib/transfers/split-slack-alert"
import { logStripeWebhookError, logStripeWebhookInfo } from "@/lib/stripe-webhook-observability"
import type { PayoutGateDecision } from "@/lib/finance/payout-gate"
import { evaluatePayoutGateForRun } from "@/lib/finance/payout-gate.server"
import { prisma } from "@/lib/prisma"
import { getStripeClient } from "@/lib/stripe"
import * as Sentry from "@sentry/nextjs"

const MAX_ATTEMPTS = 3
/** A run owns an attempt for this long (far above the Stripe client's own timeouts); a crashed run's lease expires. */
export const TRANSFER_LEASE_MS = 5 * 60 * 1000

export type ProcessTransfersResult = {
  processed: number
  /** Pending attempts examined this run (held ones included) — `held === scanned` run after run = nothing eligible. */
  scanned?: number
  success: number
  failed: number
  held: number
  duration_ms: number
  /** The payout gate's decision for this run (lib/finance/payout-gate.ts). */
  gate?: { mode: string; verdict: string; allowed: boolean; reasons: string[] }
}

function idempotencyKey(orderId: string, role: string) {
  return `transfer_${orderId}_${role}`
}

async function syncOnboardingFailure(accountId: string) {
  const stripe = getStripeClient()
  const account = await stripe.accounts.retrieve(accountId)
  await prisma.user.updateMany({
    where: { stripeAccountId: accountId },
    data: {
      stripeOnboardedAt: null,
      stripeCapabilities: account.capabilities as Prisma.InputJsonValue,
    },
  })
}

async function applyOrderSettlement(orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      transferAttempts: true,
      product: { select: { name: true } },
    },
  })
  if (!order) return

  const splitStatus = computeSplitStatusFromAttempts(order.transferAttempts)
  const supplierAttempt = order.transferAttempts.find((a) => a.role === "SUPPLIER")
  const affiliateAttempt = order.transferAttempts.find((a) => a.role === "AFFILIATE")

  const data: Prisma.OrderUpdateInput = { splitStatus }

  if (supplierAttempt?.status === "SUCCESS") {
    data.supplierPayoutCents = supplierAttempt.amountCents
    data.stripeTransferId = supplierAttempt.stripeTransferId
    if (!order.supplierPayoutAt && supplierAttempt.lastAttemptAt) {
      data.supplierPayoutAt = supplierAttempt.lastAttemptAt
    }
  }
  if (affiliateAttempt?.status === "SUCCESS") {
    data.affiliatePayoutCents = affiliateAttempt.amountCents
    if (!order.affiliatePayoutAt && affiliateAttempt.lastAttemptAt) {
      data.affiliatePayoutAt = affiliateAttempt.lastAttemptAt
    }
  }
  if (splitStatus === "SUCCESS") {
    // Never overwrite a refund state with SETTLED (a charge refunded after the payouts left is owned by the clawback pipeline).
    data.paymentSettlementStatus = settlementAfterTransfersSucceeded(order.paymentSettlementStatus)
    if (order.payoutStatus === "PENDING") {
      data.payoutStatus = "PAID"
    }
    const destinations = order.transferAttempts
      .map((a) => a.destination)
      .filter(Boolean)
    if (destinations.length > 0) {
      await prisma.user.updateMany({
        where: { stripeAccountId: { in: destinations } },
        data: { stripeOnboardedAt: new Date() },
      })
    }
  }

  await prisma.order.update({ where: { id: orderId }, data })

  logStripeWebhookInfo({
    level: "info",
    metric: "webhook_checkout_completed",
    orderId,
    supplierTransferId: supplierAttempt?.stripeTransferId ?? null,
    affiliateTransferId: affiliateAttempt?.stripeTransferId ?? null,
    splitStatus,
  })
}

async function notifyTerminalFailure(args: {
  orderId: string
  role: TransferRole
  errorCode: string | null
  attempts: number
  status: string
}) {
  if (args.status !== "FAILED" || args.attempts < MAX_ATTEMPTS) return
  await alertSplitTransferFailed({
    orderId: args.orderId,
    role: args.role,
    errorCode: args.errorCode,
    attempts: args.attempts,
  })
}

/** Never throws: a failure here is alerted and left to the reconciliation, the transfer itself already happened. */
async function clawBackRefundsDuringTransfer(orderId: string, role: string, seenRefundIds: ReadonlySet<string>) {
  try {
    const after = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        status: true,
        paymentSettlementStatus: true,
        totalCents: true,
        subtotalCents: true,
        sellingPriceCents: true,
        taxCents: true,
        stripeRefunds: { select: { stripeRefundId: true, amountCents: true } },
      },
    })
    const late = (after?.stripeRefunds ?? []).filter((r) => !seenRefundIds.has(r.stripeRefundId))
    if (!after || late.length === 0) return
    logStripeWebhookError({
      level: "error",
      metric: "refund_during_transfer",
      orderId,
      role,
      amount: late.reduce((n, r) => n + r.amountCents, 0),
    })
    const { clawbackOrderPayoutsOnPartialRefund, clawbackOrderPayoutsOnRefund } = await import("@/lib/order-payout")
    if (isOrderClosedForPayout(after)) {
      await clawbackOrderPayoutsOnRefund(orderId)
      return
    }
    const total = orderChargedTotalCents(after)
    for (const r of late) {
      await clawbackOrderPayoutsOnPartialRefund(orderId, {
        stripeRefundId: r.stripeRefundId,
        refundAmountCents: r.amountCents,
        orderTotalCents: total,
      })
    }
  } catch (err) {
    logStripeWebhookError({
      level: "error",
      metric: "refund_during_transfer_clawback_failed",
      orderId,
      role,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function processOneAttempt(
  attemptId: string
): Promise<"success" | "failed" | "skipped" | "held"> {
  const attempt = await prisma.transferAttempt.findUnique({
    where: { id: attemptId },
    include: {
      order: {
        include: {
          product: { select: { name: true } },
          returns: { select: { status: true } },
          autoBuyLog: { select: { status: true } },
          supplierFulfillmentLinks: {
            select: {
              supplierFulfillmentOrder: { select: { status: true } },
            },
          },
        },
      },
    },
  })
  if (!attempt || attempt.status !== "PENDING" || attempt.attempts >= MAX_ATTEMPTS) {
    return "skipped"
  }

  if (attempt.order.payoutStatus === "PAID") {
    console.log("[transfer-gating]", {
      orderId: attempt.orderId,
      role: attempt.role,
      reason: "already_paid_via_lightning",
    })
    return "skipped"
  }

  // Lightning holds the order (in flight, or kept PROCESSING because a transfer's outcome is unknown): never pay
  // alongside it — the attempt stays PENDING, no counter consumed (A3 hotfix, 2026-11-25).
  if (attempt.order.payoutStatus === "PROCESSING") {
    console.log("[transfer-gating]", {
      orderId: attempt.orderId,
      role: attempt.role,
      reason: "lightning_processing",
    })
    return "skipped"
  }

  // A refunded / cancelled order must not release a transfer: cancel the pending attempt instead of paying out of a
  // charge that went back to the buyer (finalisation master doc, D1/D3).
  if (isOrderClosedForPayout(attempt.order)) {
    console.log("[transfer-gating]", {
      orderId: attempt.orderId,
      role: attempt.role,
      reason: "order_closed",
      status: attempt.order.status,
      settlementStatus: attempt.order.paymentSettlementStatus,
    })
    await prisma.$transaction(async (tx) => {
      await supersedePendingTransferAttempt(tx, attempt.orderId, attempt.role, "ORDER_CLOSED")
    })
    return "skipped"
  }

  // A dispute (chargeback) is open on the charge: the buyer's bank already pulled the money from the platform balance, so
  // nothing may be released until it is decided. The attempt stays PENDING (not cancelled, attempts not consumed): it is
  // released after a won dispute and superseded as ORDER_CLOSED after a lost one (finalisation master doc, D7). The ledger
  // is asked, not only `Order.status`: another writer can overwrite "disputed" with "shipped" while the dispute is open.
  if (isOrderPayoutHeldForDispute(attempt.order, await hasOpenDisputeHold(attempt.orderId))) {
    console.log("[transfer-gating]", {
      orderId: attempt.orderId,
      role: attempt.role,
      reason: "dispute_open",
      status: attempt.order.status,
    })
    return "held"
  }

  const beneficiaryRole = attempt.role as "SUPPLIER" | "AFFILIATE"
  if (await marketplaceRoleAlreadySettled(attempt.orderId, beneficiaryRole)) {
    await prisma.$transaction(async (tx) => {
      await supersedePendingTransferAttempt(tx, attempt.orderId, attempt.role, "ALREADY_SETTLED")
    })
    await applyOrderSettlement(attempt.orderId)
    return "skipped"
  }

  const gate = evaluateTransferReleaseForRole(attempt.role, {
    status: attempt.order.status,
    usesAffisellAutoBuy: attempt.order.usesAffisellAutoBuy,
    shippedAt: attempt.order.shippedAt,
    trackingNumber: attempt.order.trackingNumber,
    deliveredAt: attempt.order.deliveredAt,
    deliveryConfirmedAt: attempt.order.deliveryConfirmedAt,
    deliveryConfirmedBy: attempt.order.deliveryConfirmedBy,
    payoutEligibleAt: attempt.order.payoutEligibleAt,
    fulfillmentStatus: attempt.order.fulfillmentStatus,
    autoBuyLogStatus: attempt.order.autoBuyLog?.status ?? null,
    supplierJobStatuses: attempt.order.supplierFulfillmentLinks.map(
      (l) => l.supplierFulfillmentOrder.status
    ),
    returns: attempt.order.returns,
  })

  if (!gate.eligible) {
    console.log("[transfer-gating]", {
      orderId: attempt.orderId,
      role: attempt.role,
      phase: gate.phase,
      reason: gate.reason,
    })
    return "held"
  }

  // ── Claim the attempt (one run at a time) ────────────────────────────────────────────────────────────────────
  // The cron and the webhook-triggered release can run the same attempt at once. Both would call Stripe (the shared
  // idempotency key prevents a second transfer only if both requests are IDENTICAL), and the loser's error path could
  // overwrite a SUCCESS. A conditional update takes a short lease on the row: only the run whose update matches goes on.
  // Attempts are not consumed (a held attempt must stay retryable); the lease expires by itself.
  const leaseNow = new Date()
  const claimed = await prisma.transferAttempt.updateMany({
    where: {
      id: attempt.id,
      status: "PENDING",
      OR: [{ lastAttemptAt: null }, { lastAttemptAt: { lt: new Date(leaseNow.getTime() - TRANSFER_LEASE_MS) } }],
    },
    data: { lastAttemptAt: leaseNow },
  })
  if (claimed.count !== 1) {
    console.log("[transfer-gating]", { orderId: attempt.orderId, role: attempt.role, reason: "claimed_by_another_run" })
    return "skipped"
  }

  const stripe = getStripeClient()
  const now = new Date()
  const nextAttempts = attempt.attempts + 1

  try {
    const account = await stripe.accounts.retrieve(attempt.destination)
    if (account.capabilities?.transfers !== "active") {
      await prisma.transferAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "FAILED",
          errorCode: "AFFILIATE_ONBOARDING_REQUIRED",
          errorMessage: `transfers not active for ${attempt.destination}`,
          attempts: nextAttempts,
          lastAttemptAt: now,
        },
      })
      await syncOnboardingFailure(attempt.destination)
      await notifyTerminalFailure({
        orderId: attempt.orderId,
        role: attempt.role,
        errorCode: "AFFILIATE_ONBOARDING_REQUIRED",
        attempts: nextAttempts,
        status: "FAILED",
      })
      await applyOrderSettlement(attempt.orderId)
      return "failed"
    }

    // Last line of defence before money leaves: total paid + this transfer ≤ line HT.
    const alreadyPaid = await prisma.transferAttempt.findMany({
      where: { orderId: attempt.orderId, status: "SUCCESS", NOT: { id: attempt.id } },
      select: { amountCents: true },
    })
    const budget = checkTransferBudget({
      lineHtCents: orderTransferCeilingCents(attempt.order),
      transferCents: [attempt.amountCents],
      alreadyPaidCents: alreadyPaid.reduce((s, a) => s + a.amountCents, 0),
    })
    if (!budget.ok) {
      logStripeWebhookError({
        level: "error",
        metric: "transfer_blocked_exceeds_line",
        orderId: attempt.orderId,
        role: attempt.role,
        amount: attempt.amountCents,
        excessCents: budget.excessCents,
        mode: moneyGuardMode(),
      })
      if (moneyGuardMode() === "enforce") {
        await prisma.transferAttempt.update({
          where: { id: attempt.id },
          data: {
            status: "FAILED",
            errorCode: PAYOUT_EXCEEDS_LINE_ERROR,
            errorMessage: `Transfer would exceed the line total by ${budget.excessCents} cents`,
            attempts: MAX_ATTEMPTS,
            lastAttemptAt: now,
          },
        })
        await notifyTerminalFailure({
          orderId: attempt.orderId,
          role: attempt.role,
          errorCode: PAYOUT_EXCEEDS_LINE_ERROR,
          attempts: MAX_ATTEMPTS,
          status: "FAILED",
        })
        await applyOrderSettlement(attempt.orderId)
        return "failed"
      }
    }

    // ── Last read before money leaves ──────────────────────────────────────────────────────────────────────────
    // The attempt and its order were read at the start of this run, BEFORE the Stripe account call: a refund, a
    // cancellation or a Lightning payout may have landed since. Re-read the order and its refunds now, as late as
    // possible, and pay only what is still owed.
    const fresh = await prisma.order.findUnique({
      where: { id: attempt.orderId },
      select: {
        status: true,
        paymentSettlementStatus: true,
        payoutStatus: true,
        totalCents: true,
        subtotalCents: true,
        sellingPriceCents: true,
        taxCents: true,
        currency: true,
        stripeChargeId: true,
        stripePaymentIntentId: true,
        stripeSessionId: true,
        stripeRefunds: { select: { stripeRefundId: true, amountCents: true } },
      },
    })
    if (!fresh) return "held"
    if (fresh.payoutStatus === "PAID" || fresh.payoutStatus === "PROCESSING") {
      console.log("[transfer-gating]", { orderId: attempt.orderId, role: attempt.role, reason: "lightning_at_release" })
      return "skipped"
    }
    if (isOrderClosedForPayout(fresh)) {
      console.log("[transfer-gating]", { orderId: attempt.orderId, role: attempt.role, reason: "order_closed_at_release" })
      await prisma.$transaction(async (tx) => {
        await supersedePendingTransferAttempt(tx, attempt.orderId, attempt.role, "ORDER_CLOSED")
      })
      return "skipped"
    }
    // A dispute opened since the attempt was loaded (D7): held, attempt kept PENDING.
    if (isOrderPayoutHeldForDispute(fresh, await hasOpenDisputeHold(attempt.orderId))) {
      console.log("[transfer-gating]", { orderId: attempt.orderId, role: attempt.role, reason: "dispute_open_at_release" })
      return "held"
    }

    // ── Stripe itself must agree with our rows (a refund whose webhook never arrived, a dispute we did not record) ──
    const stripeCheck = await verifyReleaseWithStripe(
      stripe,
      { id: attempt.orderId, ...fresh },
      fresh.stripeRefunds,
    )
    if (!stripeCheck.ok) {
      logStripeWebhookError({
        level: "error",
        metric: "transfer_held_stripe_check",
        orderId: attempt.orderId,
        role: attempt.role,
        reason: stripeCheck.reason,
        detail: stripeCheck.detail,
      })
      // Explainable trace on the attempt itself; it stays PENDING and its attempts are not consumed.
      await prisma.transferAttempt.update({
        where: { id: attempt.id },
        data: {
          errorCode: `STRIPE_CHECK_${stripeCheck.reason.toUpperCase()}`,
          errorMessage: stripeCheck.detail.slice(0, 500),
        },
      })
      return "held"
    }

    const refundsAtRelease = fresh.stripeRefunds
    const { payableCents, refundShareCents } = payableAfterRefunds({
      scheduledCents: attempt.amountCents,
      refundCents: refundsAtRelease.map((r) => r.amountCents),
      orderChargedTotalCents: orderChargedTotalCents(fresh),
    })
    if (payableCents < 1) {
      await prisma.$transaction(async (tx) => {
        await supersedePendingTransferAttempt(tx, attempt.orderId, attempt.role, "REFUNDED_SHARE")
      })
      return "skipped"
    }

    // ── A transfer this attempt already created? (crash between the Stripe call and its record) ────────────────
    // The idempotency key protects a replay for ~24 h only; after that a second call would pay twice. Stripe's list
    // is searched first; if the search itself fails, nothing is created (held, retried on the next run).
    let existing: ExistingTransfer | null
    let several: ExistingTransfer[] = []
    let unlisted = false
    try {
      const page = await stripe.transfers.list({ transfer_group: attempt.orderId, limit: 100 })
      const found = findExistingTransfers(page.data, { role: attempt.role, destination: attempt.destination })
      existing = found.length === 1 ? found[0]! : null
      if (found.length > 1) several = found
      // More than 100 transfers in one order's group: the search is not exhaustive, so "none found" proves nothing.
      unlisted = Boolean((page as { has_more?: boolean }).has_more) && found.length === 0
    } catch (searchErr) {
      logStripeWebhookError({
        level: "error",
        metric: "transfer_search_failed",
        orderId: attempt.orderId,
        role: attempt.role,
        error: searchErr instanceof Error ? searchErr.message : String(searchErr),
      })
      return "held"
    }
    const reversedOnly = Boolean(existing?.reversed)
    if (several.length > 0 || unlisted || reversedOnly) {
      // This beneficiary was ALREADY paid more than once for this order (a past double payment, possibly from another
      // rail or a legacy path), or Stripe's list is incomplete. Never adopt one at random, never pay again: a person
      // decides. The attempt stays PENDING with an explainable trace; its attempts are not consumed.
      // reversedOnly: this leg WAS paid, then the transfer was fully reversed — paying again or calling it paid are both
      // decisions about money that left and came back; a person makes them.
      const code =
        several.length > 0
          ? "EXISTING_TRANSFERS_SEVERAL"
          : reversedOnly
            ? "EXISTING_TRANSFER_REVERSED"
            : "EXISTING_TRANSFERS_UNLISTED"
      logStripeWebhookError({
        level: "error",
        metric: "transfer_held_existing_transfers",
        orderId: attempt.orderId,
        role: attempt.role,
        reason: code,
        transferIds: several.map((t) => t.id).join(","),
      })
      await prisma.transferAttempt.update({
        where: { id: attempt.id },
        data: {
          errorCode: code,
          errorMessage: several.length
            ? `already paid ${several.length}x: ${several.map((t) => `${t.id}=${t.amount}`).join(", ")}`.slice(0, 500)
            : reversedOnly
              ? `paid by ${existing!.id} then fully reversed`
              : "transfer group has more than 100 transfers; existing payment not provable",
        },
      })
      return "held"
    }
    if (existing && existing.amount > payableCents) {
      // Money already left above what is owed now (a refund landed after the lost call): record the truth, alert.
      logStripeWebhookError({
        level: "error",
        metric: "adopted_transfer_exceeds_payable",
        orderId: attempt.orderId,
        role: attempt.role,
        amount: existing.amount,
        excessCents: existing.amount - payableCents,
      })
    }

    // ── Still ours? (fencing) ────────────────────────────────────────────────────────────────────────────────────
    // Each Stripe call above may take up to ~240 s (SDK defaults: 80 s timeout, 2 network retries), so a run can outlive
    // its 5-minute lease and another worker can claim the attempt meanwhile. Right before money leaves, renew the lease
    // ONLY if it is still the one this run took; otherwise stop without creating anything. The renewed lease covers the
    // create call itself (≤ ~240 s < 5 min). Two concurrent creates would still share the idempotency key, but this run
    // no longer relies on that alone.
    if (!existing) {
      const renewed = await prisma.transferAttempt.updateMany({
        where: { id: attempt.id, status: "PENDING", lastAttemptAt: leaseNow },
        data: { lastAttemptAt: new Date() },
      })
      if (renewed.count !== 1) {
        logStripeWebhookError({
          level: "error",
          metric: "transfer_lease_lost_before_create",
          orderId: attempt.orderId,
          role: attempt.role,
        })
        return "skipped"
      }
    }

    const sourceTransaction = attempt.order.stripeChargeId ?? undefined
    const transfer = existing
      ? { id: existing.id, amount: existing.amount }
      : await stripe.transfers.create(
          {
            amount: payableCents,
            currency: "eur",
            destination: attempt.destination,
            transfer_group: attempt.orderId,
            ...(sourceTransaction ? { source_transaction: sourceTransaction } : {}),
            metadata: {
              orderId: attempt.orderId,
              role: attempt.role,
              scheduledCents: String(attempt.amountCents),
              refundShareCents: String(refundShareCents),
              stripeCheckedRefundCents: String(stripeCheck.stripeRefundCents),
            },
          },
          { idempotencyKey: idempotencyKey(attempt.orderId, attempt.role) },
        )
    const transferredCents = existing ? existing.amount : payableCents

    const paidAt = new Date()
    const beneficiaryRole = attempt.role as "SUPPLIER" | "AFFILIATE"
    const userId =
      beneficiaryRole === "SUPPLIER" ? attempt.order.supplierId : attempt.order.affiliateId

    await prisma.$transaction(async (tx) => {
      await tx.transferAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "SUCCESS",
          stripeTransferId: transfer.id,
          errorCode: null,
          errorMessage: null,
          attempts: nextAttempts,
          lastAttemptAt: paidAt,
        },
      })

      await recordStripePayoutSettlement(tx, {
        orderId: attempt.orderId,
        beneficiaryRole,
        userId,
        // What really moved (after refunds), not the scheduled share: the ledger explains every cent.
        amountCents: transferredCents,
        stripeTransferId: transfer.id,
        payoutRail: "connect",
        productName: attempt.order.product?.name ?? null,
        paidAt,
      })
    })

    // ── A refund that landed WHILE the transfer was in flight ────────────────────────────────────────────────────
    // Its webhook ran when this role was not yet recorded as paid, so its clawback found nothing to take back. Now that
    // the transfer is recorded, apply that clawback (same functions, idempotent ledger keys per refund).
    await clawBackRefundsDuringTransfer(attempt.orderId, attempt.role, new Set(refundsAtRelease.map((r) => r.stripeRefundId)))

    logStripeWebhookInfo({
      level: "info",
      metric: "transfer_created",
      orderId: attempt.orderId,
      role: attempt.role,
      amount: attempt.amountCents,
      destination: attempt.destination,
      id: transfer.id,
    })

    await applyOrderSettlement(attempt.orderId)

    if (attempt.role === "AFFILIATE") {
      try {
        const { payLegionOverrideForOrder } = await import("@/lib/legion/pay-referral-override")
        await payLegionOverrideForOrder(attempt.orderId)
      } catch (legionPayErr) {
        console.error("[legion]", {
          result: "override_pay_hook_failed",
          orderId: attempt.orderId,
          error: legionPayErr instanceof Error ? legionPayErr.message : String(legionPayErr),
        })
      }
    }

    return "success"
  } catch (error) {
    let errorCode: string | null = null
    let errorMessage = error instanceof Error ? error.message : String(error)

    if (error instanceof Stripe.errors.StripeError) {
      errorCode = error.code ?? error.type
      errorMessage = error.message
      if (error.code === "insufficient_capabilities_for_transfer") {
        errorCode = "AFFILIATE_ONBOARDING_REQUIRED"
        await syncOnboardingFailure(attempt.destination)
      }
    } else if (errorMessage.startsWith("AFFILIATE_ONBOARDING_REQUIRED:")) {
      errorCode = "AFFILIATE_ONBOARDING_REQUIRED"
      await syncOnboardingFailure(attempt.destination)
    }

    // FIN-06: only an error that PROVES Stripe created nothing may consume the attempt and, at the cap, end it FAILED.
    // A connection error, a Stripe 5xx, a timeout or ANY error after the create call (ledger write, crash…) leaves the
    // outcome unknown: the transfer may exist. Such an attempt stays PENDING and scannable (attempts capped below the
    // limit); the next run first searches Stripe for an earlier transfer of this leg (adopted, never paid twice), else
    // retries under the same idempotency key. It is never turned into a definitive failure that someone would "redo".
    const provenNotCreated = isProvenNotCreated(error, errorCode)
    const terminal = provenNotCreated && nextAttempts >= MAX_ATTEMPTS
    const recordedAttempts = provenNotCreated ? nextAttempts : Math.min(nextAttempts, MAX_ATTEMPTS - 1)
    if (!provenNotCreated) {
      errorCode = errorCode ? `OUTCOME_UNKNOWN:${errorCode}` : "OUTCOME_UNKNOWN"
      logStripeWebhookError({
        level: "error",
        metric: "transfer_outcome_unknown",
        orderId: attempt.orderId,
        role: attempt.role,
        errorCode,
        attempts: nextAttempts,
      })
    }

    // Conditional — two reasons, one rule: (1) a racing rail (Lightning, A3 hotfix #13) may have recorded this leg SUCCESS
    // while our Stripe call failed (shared idempotency key, other parameters = idempotency error); (2) another run of this
    // job (lease outlived, #28) may have recorded a SUCCESS meanwhile. A failure never overwrites a SUCCESS.
    await prisma.transferAttempt.updateMany({
      where: { id: attempt.id, status: "PENDING" },
      data: {
        status: terminal ? "FAILED" : "PENDING",
        errorCode,
        errorMessage,
        attempts: recordedAttempts,
        lastAttemptAt: now,
      },
    })

    logStripeWebhookError({
      level: "error",
      metric: "transfer_attempt_failed",
      orderId: attempt.orderId,
      role: attempt.role,
      errorCode,
      accountId: attempt.destination,
      attempts: nextAttempts,
    })

    await notifyTerminalFailure({
      orderId: attempt.orderId,
      role: attempt.role,
      errorCode,
      attempts: recordedAttempts,
      status: terminal ? "FAILED" : "PENDING",
    })

    await applyOrderSettlement(attempt.orderId)
    return "failed"
  }
}

/** At most this many attempts that reach Stripe per run (as before: 50). */
export const TRANSFER_JOB_MAX_ACTED = 50
/** Rows read per page, and the most rows one run may examine (held ones included). */
export const TRANSFER_JOB_PAGE = 50
export const TRANSFER_JOB_SCAN_CAP = 1000
/** Leaves margin under the route's maxDuration. */
export const TRANSFER_JOB_TIME_BUDGET_MS = 200_000

export async function runProcessTransfersJob(options?: {
  metric?: string
  orderId?: string
  /** Tests only: the per-attempt processor (defaults to the real one). */
  processOne?: (attemptId: string) => Promise<"success" | "failed" | "skipped" | "held">
  /** Tests only: the payout gate (defaults to the real one, which computes the preflight now). */
  gate?: (job: string) => Promise<PayoutGateDecision>
}): Promise<ProcessTransfersResult> {
  const processOne = options?.processOne ?? processOneAttempt
  const started = Date.now()
  const metric = options?.metric ?? "transfer_job_run"

  // Payout gate (FIN-07 step 2): judged BEFORE any attempt is read. In `enforce` mode a BLOCK stops the whole run —
  // nothing is paid, nothing is touched, the next run judges again. Default mode `observe` only logs.
  const gate = await (options?.gate ?? ((job: string) => evaluatePayoutGateForRun({ job })))(metric)
  const gateSummary = { mode: gate.mode, verdict: gate.verdict, allowed: gate.allowed, reasons: gate.reasons }
  if (!gate.allowed) {
    console.warn("[process-transfers]", { metric, result: "stopped_by_payout_gate", reasons: gate.reasons })
    return { processed: 0, scanned: 0, success: 0, failed: 0, held: 0, duration_ms: Date.now() - started, gate: gateSummary }
  }

  // Head-of-line fix (session B, 02/12): the job used to look at the 50 OLDEST pending attempts only. A held attempt
  // (not yet eligible: not delivered, return window open, dispute…) stays PENDING without consuming an attempt, so once
  // 50 old attempts were held, no newer attempt — however eligible — was EVER reached by the cron (production runs
  // since 28/11: `processed 0, held 50` every time). The job now pages through the queue (stable keyset order) until
  // it has ACTED on `TRANSFER_JOB_MAX_ACTED` attempts (Stripe calls bounded as before), or scanned
  // `TRANSFER_JOB_SCAN_CAP` rows, or used its time budget. Order, gates and per-attempt logic are unchanged.
  let success = 0
  let failed = 0
  let held = 0
  let scanned = 0
  let cursor: { createdAt: Date; id: string } | null = null
  while (success + failed < TRANSFER_JOB_MAX_ACTED && scanned < TRANSFER_JOB_SCAN_CAP && Date.now() - started < TRANSFER_JOB_TIME_BUDGET_MS) {
    const page: Array<{ id: string; createdAt: Date }> = await prisma.transferAttempt.findMany({
      where: {
        status: "PENDING",
        attempts: { lt: MAX_ATTEMPTS },
        ...(options?.orderId ? { orderId: options.orderId } : {}),
        ...(cursor
          ? { OR: [{ createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } }] }
          : {}),
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: TRANSFER_JOB_PAGE,
      select: { id: true, createdAt: true },
    })
    if (page.length === 0) break
    for (const row of page) {
      scanned += 1
      const outcome = await processOne(row.id)
      if (outcome === "success") success += 1
      if (outcome === "failed") failed += 1
      if (outcome === "held") held += 1
      if (success + failed >= TRANSFER_JOB_MAX_ACTED || Date.now() - started >= TRANSFER_JOB_TIME_BUDGET_MS) break
    }
    const last = page[page.length - 1]!
    cursor = { createdAt: last.createdAt, id: last.id }
    if (page.length < TRANSFER_JOB_PAGE) break
  }
  // Catch-up: affiliate already settled (or zero affiliate transfer) but Légion override still reserved.
  try {
    const reserved = await prisma.order.findMany({
      where: {
        legionPayoutStatus: "reserved",
        legionOverrideAmount: { gt: 0 },
        ...(options?.orderId ? { id: options.orderId } : {}),
        OR: [
          { affiliatePayoutAt: { not: null } },
          {
            transferAttempts: {
              some: { role: "AFFILIATE", status: "SUCCESS" },
            },
          },
          { payoutStatus: "PAID" },
        ],
      },
      take: 20,
      select: { id: true },
      orderBy: { paidAt: "asc" },
    })
    const { payLegionOverrideForOrder } = await import("@/lib/legion/pay-referral-override")
    for (const row of reserved) {
      await payLegionOverrideForOrder(row.id)
    }
  } catch (catchUpErr) {
    console.error("[legion]", {
      result: "override_catchup_failed",
      error: catchUpErr instanceof Error ? catchUpErr.message : String(catchUpErr),
    })
  }

  const duration_ms = Date.now() - started
  const processed = success + failed

  logStripeWebhookInfo({
    level: "info",
    metric,
    processed,
    success,
    failed,
    held,
    scanned,
    duration_ms,
    orderId: options?.orderId ?? null,
  })

  if (failed > 0 && process.env.SENTRY_DSN?.trim()) {
    Sentry.captureMessage("Resettle failures", {
      level: "warning",
      extra: { failed, processed, success, held, metric },
    })
  }

  return { processed, success, failed, held, scanned, duration_ms, gate: gateSummary }
}

/** Stripe error types that guarantee no transfer was created (the request was refused before any money moved). */
const NOT_CREATED_STRIPE_TYPES = new Set([
  "StripeInvalidRequestError",
  "StripeCardError",
  "StripePermissionError",
  "StripeAuthenticationError",
  "StripeIdempotencyError",
  "StripeRateLimitError",
])

/**
 * FIN-06. True only when the failure proves Stripe created nothing. Everything else — connection errors, Stripe API
 * (5xx) errors, timeouts, unknown or non-Stripe errors (thrown after the create call, e.g. while recording it) — is an
 * unknown outcome. Pure.
 */
export function isProvenNotCreated(error: unknown, errorCode: string | null): boolean {
  if (errorCode === "AFFILIATE_ONBOARDING_REQUIRED") return true
  const type = (error as { type?: unknown } | null)?.type
  return typeof type === "string" && NOT_CREATED_STRIPE_TYPES.has(type)
}
