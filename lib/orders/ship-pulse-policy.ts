import type { OrderShipExtensionStatus } from "@prisma/client"

import {
  SHIP_EXTENSION_BUYER_RESPONSE_MS,
  SHIP_EXTENSION_SUPPLIER_GRACE_MS,
} from "@/lib/supplier-ship-sla-shared"

export type ShipExtensionRow = {
  status: OrderShipExtensionStatus
  buyerExpiresAt: Date
  newDeadlineAt: Date | null
  createdAt: Date
}

export type ShipPulseCancelInput = {
  now: Date
  deadline: Date
  trackingNumber: string | null
  supplierMessageCount: number
  extensions: ShipExtensionRow[]
}

export type ShipPulseCancelDecision = {
  eligible: boolean
  reason:
    | "has_tracking"
    | "before_deadline"
    | "pending_extension"
    | "accepted_extension_active"
    | "supplier_grace"
    | "extension_rejected"
    | "extension_expired"
    | "accepted_extension_breached"
    | "no_engagement"
    | "stale_breach_needs_review"
}

/**
 * R12 (03/12/2026): the auto-cancel had no age bound. When it started running it cancelled and refunded a backlog of
 * orders 70–98 days after payment (71 refunds in 6 days, most on one test buyer account). An order breached long ago
 * is no longer an SLA event but an anomaly (outage, test traffic, data issue) — and in live mode a refund months later
 * can pay back goods that did leave without tracking. Beyond this lateness the order goes to a person, never to an
 * automatic refund. The normal flow (cancel ~13 days after payment) is unchanged.
 */
export const AUTO_CANCEL_MAX_LATENESS_MS = 7 * 24 * 60 * 60 * 1000

export function orderHasShipmentTracking(trackingNumber: string | null | undefined): boolean {
  return Boolean(trackingNumber?.trim())
}

function latestExtension(extensions: ShipExtensionRow[]): ShipExtensionRow | null {
  if (extensions.length === 0) return null
  return [...extensions].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!
}

/** The moment the order became cancellable at the latest: deadline + supplier grace, or the latest extension time. */
export function shipPulseCancellableSince(input: Pick<ShipPulseCancelInput, "deadline" | "extensions">): Date {
  const times = [input.deadline.getTime() + SHIP_EXTENSION_SUPPLIER_GRACE_MS]
  const latest = latestExtension(input.extensions)
  if (latest) {
    times.push(latest.createdAt.getTime(), latest.buyerExpiresAt.getTime())
    if (latest.newDeadlineAt) times.push(latest.newDeadlineAt.getTime())
  }
  return new Date(Math.max(...times))
}

export function evaluateShipPulseAutoCancel(input: ShipPulseCancelInput): ShipPulseCancelDecision {
  const decision = evaluateShipPulseAutoCancelCore(input)
  if (!decision.eligible) return decision
  const lateness = input.now.getTime() - shipPulseCancellableSince(input).getTime()
  if (lateness > AUTO_CANCEL_MAX_LATENESS_MS) return { eligible: false, reason: "stale_breach_needs_review" }
  return decision
}

function evaluateShipPulseAutoCancelCore(input: ShipPulseCancelInput): ShipPulseCancelDecision {
  const nowMs = input.now.getTime()
  const deadlineMs = input.deadline.getTime()

  if (orderHasShipmentTracking(input.trackingNumber)) {
    return { eligible: false, reason: "has_tracking" }
  }
  if (nowMs < deadlineMs) {
    return { eligible: false, reason: "before_deadline" }
  }

  const latest = latestExtension(input.extensions)

  if (latest?.status === "PENDING" && latest.buyerExpiresAt.getTime() > nowMs) {
    return { eligible: false, reason: "pending_extension" }
  }

  if (
    latest?.status === "ACCEPTED" &&
    latest.newDeadlineAt &&
    latest.newDeadlineAt.getTime() > nowMs
  ) {
    return { eligible: false, reason: "accepted_extension_active" }
  }

  if (latest?.status === "REJECTED") {
    return { eligible: true, reason: "extension_rejected" }
  }

  if (latest?.status === "PENDING" && latest.buyerExpiresAt.getTime() <= nowMs) {
    return { eligible: true, reason: "extension_expired" }
  }

  if (
    latest?.status === "ACCEPTED" &&
    latest.newDeadlineAt &&
    latest.newDeadlineAt.getTime() <= nowMs
  ) {
    return { eligible: true, reason: "accepted_extension_breached" }
  }

  if (latest?.status === "EXPIRED") {
    return { eligible: true, reason: "extension_expired" }
  }

  const graceEnds = deadlineMs + SHIP_EXTENSION_SUPPLIER_GRACE_MS
  if (input.supplierMessageCount === 0 && !latest && nowMs < graceEnds) {
    return { eligible: false, reason: "supplier_grace" }
  }

  if (!latest && input.supplierMessageCount > 0 && nowMs < graceEnds) {
    return { eligible: false, reason: "supplier_grace" }
  }

  if (!latest && input.supplierMessageCount === 0 && nowMs >= graceEnds) {
    return { eligible: true, reason: "no_engagement" }
  }

  if (!latest && input.supplierMessageCount > 0 && nowMs >= graceEnds) {
    return { eligible: true, reason: "no_engagement" }
  }

  return { eligible: false, reason: "supplier_grace" }
}

export function buyerExtensionResponseExpiresAt(from = new Date()): Date {
  return new Date(from.getTime() + SHIP_EXTENSION_BUYER_RESPONSE_MS)
}
