import type { TransferRole } from "@prisma/client"

import { recordStripePayoutSettlement } from "@/lib/payout-settlement"
import { prisma } from "@/lib/prisma"
import { getStripeClient } from "@/lib/stripe"
import { logStripeWebhookError } from "@/lib/stripe-webhook-observability"
import { findExistingTransfers, type ExistingTransfer } from "@/lib/transfers/payable-after-refunds"

/**
 * PROPOSAL submitted to session A (ORDER_CLOSED / ORDER_REFUNDED rule, 03/12/2026 — NOT validated yet).
 *
 * Before a PENDING transfer attempt of an order is closed (full refund webhook, cancellation, release-time check), find
 * out whether money already left for this leg:
 *   1. never sent (no attempt, no lease, no error, no transfer id) → closable as before;
 *   2. possibly sent → ask Stripe (read-only list of the order's transfer group; same leg match as the release path:
 *      destination + role, `findExistingTransfers`);
 *   3. exactly one matching, not fully reversed, in EUR → ADOPT it: SUCCESS + ledger PAYOUT of what really moved
 *      (amount from Stripe; an amount already partly reversed is carried into `reversedAmountCents`), so the normal
 *      refund path reverses the rest and claws it back — never a second transfer; another currency → in doubt;
 *   4. none, list complete → closable as before;
 *   5. several, fully reversed, list incomplete, or the search failed → stays PENDING with a trace (held for a person),
 *      NOT closable.
 * Found by the resilience oracle: a transfer created (response lost) just before a full refund was superseded as
 * ORDER_REFUNDED / ORDER_CLOSED and recorded nowhere, so no reversal or clawback ever followed.
 */
export type ClosedLegVerdict =
  | { kind: "close" }
  | { kind: "adopt"; transfer: ExistingTransfer & { amountReversed: number } }
  | { kind: "in_doubt"; code: string; detail: string }

type AttemptForClose = {
  id: string
  orderId: string
  role: TransferRole
  destination: string
  attempts: number
  lastAttemptAt: Date | null
  errorCode: string | null
  stripeTransferId: string | null
}

export function mayHaveBeenSent(a: Pick<AttemptForClose, "attempts" | "lastAttemptAt" | "errorCode" | "stripeTransferId">): boolean {
  return (a.attempts ?? 0) > 0 || a.lastAttemptAt != null || a.errorCode != null || a.stripeTransferId != null
}

export async function closedLegVerdict(attempt: AttemptForClose): Promise<ClosedLegVerdict> {
  if (!mayHaveBeenSent(attempt)) return { kind: "close" }
  try {
    const page = await getStripeClient().transfers.list({ transfer_group: attempt.orderId, limit: 100 })
    const found = findExistingTransfers(page.data, { role: attempt.role, destination: attempt.destination })
    if (found.length > 1) return { kind: "in_doubt", code: "CLOSE_TRANSFERS_SEVERAL", detail: found.map((t) => t.id).join(",") }
    if (found.length === 1 && found[0]!.reversed) return { kind: "in_doubt", code: "CLOSE_TRANSFER_REVERSED", detail: found[0]!.id }
    if (found.length === 1) {
      // Technical safety checks (not money rules): payouts are created in EUR only; a transfer in another currency is
      // not one of ours to adopt silently. What was already reversed is carried over, so recovery reverses the rest only.
      const raw = page.data.find((t) => t.id === found[0]!.id) as { currency?: string; amount_reversed?: number } | undefined
      if ((raw?.currency ?? "eur").toLowerCase() !== "eur") {
        return { kind: "in_doubt", code: "CLOSE_TRANSFER_CURRENCY_MISMATCH", detail: `${found[0]!.id} ${raw?.currency}` }
      }
      return { kind: "adopt", transfer: { ...found[0]!, amountReversed: Math.max(0, Math.min(raw?.amount_reversed ?? 0, found[0]!.amount)) } }
    }
    if ((page as { has_more?: boolean }).has_more) return { kind: "in_doubt", code: "CLOSE_TRANSFERS_UNLISTED", detail: "more than 100 transfers in the group" }
    return { kind: "close" }
  } catch (err) {
    return { kind: "in_doubt", code: "CLOSE_SEARCH_FAILED", detail: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Runs the verdict for every PENDING attempt of the order. Adopts what Stripe shows, traces what is in doubt, and
 * returns the roles that may now be closed. Never throws (a failure leaves everything PENDING = not closable).
 */
export async function adoptUnrecordedTransfersBeforeClose(
  orderId: string,
  source: "refund_webhook" | "transfer_job",
): Promise<{ closable: Set<TransferRole>; adopted: string[]; inDoubt: string[] }> {
  const closable = new Set<TransferRole>()
  const adopted: string[] = []
  const inDoubt: string[] = []
  try {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: { supplierId: true, affiliateId: true, product: { select: { name: true } } },
    })
    const attempts = await prisma.transferAttempt.findMany({
      where: { orderId, status: "PENDING" },
      select: { id: true, orderId: true, role: true, destination: true, attempts: true, lastAttemptAt: true, errorCode: true, stripeTransferId: true },
    })
    for (const a of attempts) {
      const v = await closedLegVerdict(a)
      if (v.kind === "close") {
        closable.add(a.role)
        continue
      }
      if (v.kind === "in_doubt") {
        inDoubt.push(a.role)
        logStripeWebhookError({ level: "error", metric: "close_transfer_in_doubt", orderId, role: a.role, reason: v.code, source })
        await prisma.transferAttempt.updateMany({
          where: { id: a.id, status: "PENDING" },
          data: { errorCode: v.code, errorMessage: v.detail.slice(0, 500) },
        })
        continue
      }
      const paidAt = new Date()
      const done = await prisma.$transaction(async (tx) => {
        const r = await tx.transferAttempt.updateMany({
          where: { id: a.id, status: "PENDING" },
          data: {
            status: "SUCCESS",
            stripeTransferId: v.transfer.id,
            reversedAmountCents: v.transfer.amountReversed,
            errorCode: "CLOSE_TRANSFER_ADOPTED",
            errorMessage: null,
            lastAttemptAt: paidAt,
          },
        })
        if (r.count !== 1) return false
        await recordStripePayoutSettlement(tx, {
          orderId,
          beneficiaryRole: a.role as "SUPPLIER" | "AFFILIATE",
          userId: a.role === "SUPPLIER" ? order?.supplierId ?? "" : order?.affiliateId ?? "",
          amountCents: v.transfer.amount,
          stripeTransferId: v.transfer.id,
          payoutRail: "connect",
          productName: order?.product?.name ?? null,
          paidAt,
        })
        return true
      })
      if (done) {
        adopted.push(a.role)
        logStripeWebhookError({ level: "error", metric: "close_transfer_adopted", orderId, role: a.role, transferId: v.transfer.id, amount: v.transfer.amount, source })
      }
    }
  } catch (err) {
    logStripeWebhookError({ level: "error", metric: "close_transfer_check_failed", orderId, source, error: err instanceof Error ? err.message : String(err) })
    return { closable: new Set(), adopted, inDoubt }
  }
  return { closable, adopted, inDoubt }
}
