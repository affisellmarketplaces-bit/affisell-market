import { autoCancelMarketplaceOrderShipSlaBreach } from "@/lib/orders/auto-cancel-ship-sla-breach"
import { retryFailedShipSlaRefunds, SHIP_SLA_REFUND_MAX_RETRIES, type ShipSlaRefundRetryResult } from "@/lib/orders/ship-sla-refund-retry"
import { initiateMarketplaceRefundPipeline } from "@/lib/marketplace-refund-pipeline"
import { expireStaleShipExtensions } from "@/lib/orders/ship-extension-actions"
import { AUTO_CANCEL_MAX_LATENESS_MS, evaluateShipPulseAutoCancel } from "@/lib/orders/ship-pulse-policy"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import type { OrderShipExtensionStatus as ShipExtensionStatus, Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import {
  resolveShipDeadlineAt,
  SHIP_EXTENSION_BUYER_RESPONSE_MS,
  SHIP_EXTENSION_MAX_EXTRA_DAYS,
  SHIP_EXTENSION_SUPPLIER_GRACE_MS,
  SUPPLIER_SHIP_SLA_MS,
} from "@/lib/supplier-ship-sla-shared"

/**
 * Orders whose deadline is older than this can no longer be auto-cancelled whatever their extensions (grace + longest
 * extension + buyer response + max lateness): they are not even fetched as candidates — otherwise a backlog sorted by
 * oldest deadline would fill every candidate slot run after run and hide fresh breaches (head-of-line, as in #88).
 */
export const SHIP_SLA_SCAN_WINDOW_MS =
  SHIP_EXTENSION_SUPPLIER_GRACE_MS +
  SHIP_EXTENSION_MAX_EXTRA_DAYS * 24 * 60 * 60 * 1000 +
  SHIP_EXTENSION_BUYER_RESPONSE_MS +
  AUTO_CANCEL_MAX_LATENESS_MS

/**
 * R12 circuit breaker: in steady state a 30-min run cancels a handful of orders. More than this means an outage
 * backlog, test traffic or a data issue — the run cancels at most this many and alerts ops instead of refunding a wave.
 */
export const SHIP_SLA_MAX_AUTO_CANCELS_PER_RUN = 10

/**
 * The cap above is GLOBAL, not per process: every claim takes a database lock and counts the auto-cancels of the last
 * `SHIP_SLA_AUTO_CANCEL_BUDGET_WINDOW_MS`, so two overlapping runs (GitHub schedule + a manual or Vercel run) share the
 * same 10. Shorter than the 30-min schedule so consecutive runs never eat each other's budget.
 */
export const SHIP_SLA_AUTO_CANCEL_BUDGET_WINDOW_MS = 20 * 60 * 1000

/** Candidates are read in pages; a run never reads more than this (the scan window bounds the set anyway). */
export const SHIP_SLA_SCAN_PAGE = 200
export const SHIP_SLA_SCAN_MAX_ROWS = 2000

/** The daily digest goes out once: first half-hour of 08:00 UTC (the cron runs every 30 min). */
export function isShipSlaDigestSlot(now: Date): boolean {
  return now.getUTCHours() === 8 && now.getUTCMinutes() < 30
}

export type EnforceShipSlaCronResult = {
  extensionsExpired: number
  scanned: number
  cancelled: number
  errors: number
  /** Breached long ago: left for a person (never auto-refunded). */
  staleForReview: string[]
  /** Eligible orders NOT cancelled this run because the circuit breaker tripped. */
  heldByBreaker: number
  /** Orders breached before the scan window (not fetched, never auto-cancelled). */
  staleBacklog: number
  /** Rows read in the scan window (paged; old breaches inside the window cannot hide fresh ones). */
  scannedRows: number
  /** Auto-cancelled orders whose refund had failed: retried here (see lib/orders/ship-sla-refund-retry.ts). */
  refundRetry: ShipSlaRefundRetryResult
  results: Array<{ orderId: string; ok: boolean; error?: string; skipped?: string }>
}

export async function runEnforceSupplierShipSlaCron(
  limit = 40
): Promise<EnforceShipSlaCronResult> {
  const extensionsExpired = await expireStaleShipExtensions(80)
  const now = new Date()
  const fallbackBefore = new Date(now.getTime() - SUPPLIER_SHIP_SLA_MS)

  const windowStart = new Date(now.getTime() - SHIP_SLA_SCAN_WINDOW_MS)
  const fallbackWindowStart = new Date(fallbackBefore.getTime() - SHIP_SLA_SCAN_WINDOW_MS)
  const awaiting = {
    status: { in: ["paid", "preparing"] },
    autoCancelledAt: null,
    cancelledEmailSentAt: null,
    trackingNumber: null,
    digitalDeliveredAt: null,
    bookingConfirmedAt: null,
  }
  // Breached before the scan window: never auto-cancelled, counted for a person (R12).
  const staleBacklog = await prisma.order.count({
    where: {
      ...awaiting,
      OR: [
        { shipDeadlineAt: { lt: windowStart } },
        { shipDeadlineAt: null, paidAt: { lt: fallbackWindowStart } },
        { shipDeadlineAt: null, paidAt: null, createdAt: { lt: fallbackWindowStart } },
      ],
    },
  })
  const candidateWhere = {
    ...awaiting,
    OR: [
      { shipDeadlineAt: { lte: now, gte: windowStart } },
      {
        shipDeadlineAt: null,
        paidAt: { lte: fallbackBefore, gte: fallbackWindowStart },
      },
      {
        shipDeadlineAt: null,
        paidAt: null,
        createdAt: { lte: fallbackBefore, gte: fallbackWindowStart },
      },
    ],
  }

  // Paged scan (R12): orders still inside the window but already past the 7-day lateness (stale_breach_needs_review)
  // sort first by deadline; a single `take` let them fill every slot and hide fresh breaches. Read on until enough
  // eligible orders are found, the window is exhausted, or the row ceiling is reached.
  const eligibleIds: string[] = []
  const staleForReview: string[] = []
  let scannedRows = 0
  let cursor: string | null = null
  while (eligibleIds.length < limit && scannedRows < SHIP_SLA_SCAN_MAX_ROWS) {
    const page: Array<{
      id: string
      shipDeadlineAt: Date | null
      paidAt: Date | null
      createdAt: Date
      trackingNumber: string | null
      shipExtensions: Array<{ status: ShipExtensionStatus; buyerExpiresAt: Date; newDeadlineAt: Date | null; createdAt: Date }>
      fulfillmentMessages: Array<{ id: string }>
    }> = await prisma.order.findMany({
      where: candidateWhere,
      select: {
        id: true,
        shipDeadlineAt: true,
        paidAt: true,
        createdAt: true,
        trackingNumber: true,
        shipExtensions: {
          orderBy: { createdAt: "desc" },
          select: {
            status: true,
            buyerExpiresAt: true,
            newDeadlineAt: true,
            createdAt: true,
          },
        },
        fulfillmentMessages: {
          where: { authorRole: "SUPPLIER" },
          select: { id: true },
        },
      },
      orderBy: [{ shipDeadlineAt: "asc" }, { id: "asc" }],
      take: SHIP_SLA_SCAN_PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    if (page.length === 0) break
    scannedRows += page.length
    cursor = page[page.length - 1]!.id
    for (const row of page) {
      if (eligibleIds.length >= limit) break
      const deadline = resolveShipDeadlineAt(row)
      const decision = evaluateShipPulseAutoCancel({
        now,
        deadline,
        trackingNumber: row.trackingNumber,
        supplierMessageCount: row.fulfillmentMessages.length,
        extensions: row.shipExtensions,
      })
      if (decision.eligible) eligibleIds.push(row.id)
      else if (decision.reason === "stale_breach_needs_review") staleForReview.push(row.id)
    }
    if (page.length < SHIP_SLA_SCAN_PAGE) break
  }

  const cap = Math.min(limit, SHIP_SLA_MAX_AUTO_CANCELS_PER_RUN)
  const heldByBreaker = Math.max(0, eligibleIds.length - cap)
  const toCancel = eligibleIds.slice(0, cap)
  const staleTotal = staleForReview.length + staleBacklog
  if (heldByBreaker > 0 || staleTotal > 0) {
    console.warn("[ship_pulse]", { metric: "auto_cancel_guard", heldByBreaker, staleForReview: staleForReview.length, staleBacklog })
  }
  // The breaker alerts at once (rare, abnormal); the stale backlog is a standing list: one digest a day (08:00–08:59 UTC).
  if (heldByBreaker > 0 || (staleTotal > 0 && isShipSlaDigestSlot(now))) {
    await opsWebhookAlert(
      [
        ":warning: *Ship Pulse — annulations automatiques retenues*",
        heldByBreaker > 0
          ? `• ${eligibleIds.length} commandes éligibles en un passage (max ${cap}) : ${heldByBreaker} reportées — vague anormale (arriéré, trafic de test ?).`
          : null,
        staleTotal > 0
          ? `• ${staleTotal} commande(s) en dépassement depuis plus de 7 jours : examen humain requis, aucun remboursement automatique${staleForReview.length ? ` (${staleForReview.slice(0, 10).join(", ")}${staleForReview.length > 10 ? "…" : ""})` : ""}.`
          : null,
      ]
        .filter(Boolean)
        .join("\n"),
    ).catch(() => {})
  }

  const results: EnforceShipSlaCronResult["results"] = []
  let cancelled = 0
  let errors = 0

  let budgetHeld = 0
  for (const id of toCancel) {
    const result = await autoCancelMarketplaceOrderShipSlaBreach(id, {
      budget: { max: SHIP_SLA_MAX_AUTO_CANCELS_PER_RUN, windowMs: SHIP_SLA_AUTO_CANCEL_BUDGET_WINDOW_MS },
    })
    if (result.skipped === "budget_exhausted") {
      // Another run used the shared budget: the rest waits for the next run (nothing is lost, nothing doubled).
      budgetHeld = toCancel.length - results.length
      break
    }
    results.push({
      orderId: id,
      ok: result.ok,
      error: result.error,
      skipped: result.skipped,
    })
    if (result.ok) cancelled += 1
    else if (result.error && !result.skipped) errors += 1
  }

  if (budgetHeld > 0) {
    console.warn("[ship_pulse]", { metric: "auto_cancel_budget_shared", budgetHeld })
  }

  const refundRetry = await retryFailedShipSlaRefunds(now, {
    findCandidates: (since) =>
      prisma.order.findMany({
        where: {
          autoCancelledAt: { gte: since },
          status: { in: ["paid", "preparing"] },
          paymentSettlementStatus: { notIn: ["REFUNDED", "REFUND_PENDING_CLAWBACK"] },
          stripeRefunds: { none: {} },
        },
        select: { id: true, autoCancelledAt: true, fulfillmentErrors: true },
        orderBy: { autoCancelledAt: "desc" },
        take: 100,
      }) as Promise<Array<{ id: string; autoCancelledAt: Date; fulfillmentErrors: unknown }>>,
    refund: (orderId) => initiateMarketplaceRefundPipeline({ orderId, source: "ship_sla_auto_cancel" }),
    saveAttempt: async (orderId, fulfillmentErrors) => {
      await prisma.order.update({ where: { id: orderId }, data: { fulfillmentErrors: fulfillmentErrors as Prisma.InputJsonValue } })
    },
  }).catch((e: unknown) => {
    console.error("[ship_pulse]", { metric: "refund_retry_failed", reason: e instanceof Error ? e.name : "error" })
    return { retried: 0, recovered: [], stillFailing: [], escalate: [] } satisfies ShipSlaRefundRetryResult
  })
  if (refundRetry.retried > 0 || refundRetry.escalate.length > 0) {
    console.warn("[ship_pulse]", {
      metric: "refund_retry",
      retried: refundRetry.retried,
      recovered: refundRetry.recovered.length,
      stillFailing: refundRetry.stillFailing.length,
      escalate: refundRetry.escalate.length,
    })
  }
  // A buyer told "refund on its way" who still has none after 24 h: a person acts (daily digest, same slot).
  if (refundRetry.escalate.length > 0 && isShipSlaDigestSlot(now)) {
    await opsWebhookAlert(
      `:rotating_light: *Ship Pulse — remboursements non aboutis* : ${refundRetry.escalate.length} commande(s) annulée(s) automatiquement sans remboursement Stripe après 24 h ou après ${SHIP_SLA_REFUND_MAX_RETRIES} tentatives (${refundRetry.escalate.slice(0, 10).join(", ")}${refundRetry.escalate.length > 10 ? "…" : ""}). Action humaine requise.`,
    ).catch(() => {})
  }

  return {
    extensionsExpired,
    scanned: eligibleIds.length,
    cancelled,
    errors,
    staleForReview,
    heldByBreaker: heldByBreaker + budgetHeld,
    staleBacklog,
    scannedRows,
    refundRetry,
    results,
  }
}
