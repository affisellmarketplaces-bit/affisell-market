import { autoCancelMarketplaceOrderShipSlaBreach } from "@/lib/orders/auto-cancel-ship-sla-breach"
import { expireStaleShipExtensions } from "@/lib/orders/ship-extension-actions"
import { AUTO_CANCEL_MAX_LATENESS_MS, evaluateShipPulseAutoCancel } from "@/lib/orders/ship-pulse-policy"
import { opsWebhookAlert } from "@/lib/ops-webhook"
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
  const candidates = await prisma.order.findMany({
    where: {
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
    },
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
    orderBy: { shipDeadlineAt: "asc" },
    take: limit * 3,
  })

  const eligibleIds: string[] = []
  const staleForReview: string[] = []
  for (const row of candidates) {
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

  const cap = Math.min(limit, SHIP_SLA_MAX_AUTO_CANCELS_PER_RUN)
  const heldByBreaker = Math.max(0, eligibleIds.length - cap)
  const toCancel = eligibleIds.slice(0, cap)
  const staleTotal = staleForReview.length + staleBacklog
  if (heldByBreaker > 0 || staleTotal > 0) {
    console.warn("[ship_pulse]", { metric: "auto_cancel_guard", heldByBreaker, staleForReview: staleForReview.length, staleBacklog })
  }
  // The breaker alerts at once (rare, abnormal); the stale backlog is a standing list: one digest a day (08:00–08:59 UTC).
  if (heldByBreaker > 0 || (staleTotal > 0 && now.getUTCHours() === 8)) {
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

  for (const id of toCancel) {
    const result = await autoCancelMarketplaceOrderShipSlaBreach(id)
    results.push({
      orderId: id,
      ok: result.ok,
      error: result.error,
      skipped: result.skipped,
    })
    if (result.ok) cancelled += 1
    else if (result.error && !result.skipped) errors += 1
  }

  return {
    extensionsExpired,
    scanned: eligibleIds.length,
    cancelled,
    errors,
    staleForReview,
    heldByBreaker,
    staleBacklog,
    results,
  }
}
