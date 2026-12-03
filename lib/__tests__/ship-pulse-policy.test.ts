import { describe, expect, it } from "vitest"

import { AUTO_CANCEL_MAX_LATENESS_MS, evaluateShipPulseAutoCancel } from "@/lib/orders/ship-pulse-policy"
import { SHIP_EXTENSION_SUPPLIER_GRACE_MS } from "@/lib/supplier-ship-sla-shared"

describe("evaluateShipPulseAutoCancel", () => {
  const deadline = new Date("2026-01-11T00:00:00Z")

  it("blocks when tracking exists", () => {
    const d = evaluateShipPulseAutoCancel({
      now: new Date("2026-01-12T00:00:00Z"),
      deadline,
      trackingNumber: "1Z999",
      supplierMessageCount: 0,
      extensions: [],
    })
    expect(d.eligible).toBe(false)
    expect(d.reason).toBe("has_tracking")
  })

  it("blocks during supplier grace without engagement", () => {
    const d = evaluateShipPulseAutoCancel({
      now: new Date(deadline.getTime() + SHIP_EXTENSION_SUPPLIER_GRACE_MS - 60_000),
      deadline,
      trackingNumber: null,
      supplierMessageCount: 0,
      extensions: [],
    })
    expect(d.eligible).toBe(false)
    expect(d.reason).toBe("supplier_grace")
  })

  it("allows cancel when extension rejected", () => {
    const d = evaluateShipPulseAutoCancel({
      now: new Date("2026-01-20T00:00:00Z"),
      deadline,
      trackingNumber: null,
      supplierMessageCount: 2,
      extensions: [
        {
          status: "REJECTED",
          buyerExpiresAt: new Date("2026-01-15T00:00:00Z"),
          newDeadlineAt: null,
          createdAt: new Date("2026-01-12T00:00:00Z"),
        },
      ],
    })
    expect(d.eligible).toBe(true)
    expect(d.reason).toBe("extension_rejected")
  })

  it("blocks while buyer has pending extension", () => {
    const d = evaluateShipPulseAutoCancel({
      now: new Date("2026-01-12T00:00:00Z"),
      deadline,
      trackingNumber: null,
      supplierMessageCount: 1,
      extensions: [
        {
          status: "PENDING",
          buyerExpiresAt: new Date("2026-01-15T00:00:00Z"),
          newDeadlineAt: null,
          createdAt: new Date("2026-01-11T01:00:00Z"),
        },
      ],
    })
    expect(d.eligible).toBe(false)
    expect(d.reason).toBe("pending_extension")
  })
})

describe("R12 — auto-cancel never refunds a breach that is long past (backlog, outage, test traffic)", () => {
  const deadline = new Date("2026-06-01T00:00:00Z")
  const day = 24 * 60 * 60 * 1000
  const base = { deadline, trackingNumber: null, supplierMessageCount: 0, extensions: [] }

  it("the normal flow is unchanged: cancellable right after deadline + grace", () => {
    const d = evaluateShipPulseAutoCancel({ ...base, now: new Date(deadline.getTime() + SHIP_EXTENSION_SUPPLIER_GRACE_MS + day) })
    expect(d).toEqual({ eligible: true, reason: "no_engagement" })
  })

  it("still cancellable up to 7 days after it became cancellable", () => {
    const d = evaluateShipPulseAutoCancel({ ...base, now: new Date(deadline.getTime() + SHIP_EXTENSION_SUPPLIER_GRACE_MS + AUTO_CANCEL_MAX_LATENESS_MS) })
    expect(d.eligible).toBe(true)
  })

  it("reproduces the incident: 78 days after payment → left for a person, never auto-refunded", () => {
    const d = evaluateShipPulseAutoCancel({ ...base, now: new Date(deadline.getTime() + 68 * day) })
    expect(d).toEqual({ eligible: false, reason: "stale_breach_needs_review" })
  })

  it("an accepted extension that ran out long ago is stale too; a recent one is not", () => {
    const ext = (newDeadlineAt: Date) => [
      { status: "ACCEPTED" as const, buyerExpiresAt: new Date(deadline.getTime() + day), newDeadlineAt, createdAt: deadline },
    ]
    expect(
      evaluateShipPulseAutoCancel({ ...base, extensions: ext(new Date(deadline.getTime() + 10 * day)), now: new Date(deadline.getTime() + 12 * day) }),
    ).toEqual({ eligible: true, reason: "accepted_extension_breached" })
    expect(
      evaluateShipPulseAutoCancel({ ...base, extensions: ext(new Date(deadline.getTime() + 10 * day)), now: new Date(deadline.getTime() + 30 * day) }),
    ).toEqual({ eligible: false, reason: "stale_breach_needs_review" })
  })

  it("tracking still wins over everything (no cancel, no review)", () => {
    expect(evaluateShipPulseAutoCancel({ ...base, trackingNumber: "1Z", now: new Date(deadline.getTime() + 90 * day) }).reason).toBe("has_tracking")
  })
})
