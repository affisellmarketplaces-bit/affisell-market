/**
 * Resilience oracle — payouts with the PRODUCTION release rules (evaluateTransferReleaseForRole is NOT mocked here),
 * two concurrent schedulers, Stripe faults, a refund landing between runs, and a transfer that already exists at
 * Stripe without a ledger row. Judged by lib/testing/resilience-oracle/invariants.ts; eligibility is asked to the
 * production function at the end (the oracle encodes no rule of its own).
 * Opt-in like process-transfers-two-schedulers-db.test.ts (CI real engine, or REAL_JOB_* sandbox variables).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { dbTestsRequested, pointAtTestDatabase } from "@/lib/testing/db-test-guard"
import { payoutInvariants, type LegView } from "@/lib/testing/resilience-oracle/invariants"
import { oracleReport } from "@/lib/testing/resilience-oracle/report"

const ADAPTER_MODE = Boolean(process.env.REAL_JOB_PRISMA_CLIENT)
const RUN = ADAPTER_MODE || dbTestsRequested()
if (RUN && !ADAPTER_MODE) pointAtTestDatabase()

vi.mock("server-only", () => ({}))
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn(), captureException: vi.fn() }))
vi.mock("@/lib/ops-webhook", () => ({ opsWebhookAlert: vi.fn(async () => {}) }))
vi.mock("@/lib/transfers/split-slack-alert", () => ({ alertSplitTransferFailed: vi.fn(async () => {}) }))
vi.mock("@/lib/legion/pay-referral-override", () => ({ payLegionOverrideForOrder: async () => ({ paid: false }) }))
vi.mock("@/lib/stripe-marketplace-commission-split", () => ({ assertTransfersActive: async () => {} }))
vi.mock("@/lib/emails/notify-order-cancelled", () => ({ notifyOrderCancelled: vi.fn(async () => {}) }))
vi.mock("@/lib/prisma", async (importOriginal) => {
  const { adapterPrismaFromEnv } = await import("@/lib/__tests__/helpers/oracle-prisma-adapter")
  const p = adapterPrismaFromEnv()
  return p ? { prisma: p, default: p, fulfillmentPrisma: p } : importOriginal()
})
const S = vi.hoisted(() => ({ state: null as unknown }))
vi.mock("@/lib/stripe", async () => {
  const { fakeStripeClient, newFakeStripeState } = await import("@/lib/testing/resilience-oracle/fake-stripe")
  S.state = newFakeStripeState(11, 0.45)
  return { getStripeClient: () => fakeStripeClient(S.state as never) }
})

const stamp = `rr${Date.now().toString(36)}`
const DAY = 86_400_000

describe.skipIf(!RUN)("resilience oracle — payouts under the production release rules", { timeout: 300_000 }, () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"]
  let job: (typeof import("@/lib/transfers/process-transfers"))["runProcessTransfersJob"]
  let rule: (typeof import("@/lib/order-transfer-gating"))["evaluateTransferReleaseForRole"]
  let refunded: (typeof import("@/lib/stripe-charge-refunded"))["handleStripeChargeRefunded"]
  let fake: import("@/lib/testing/resilience-oracle/fake-stripe").FakeStripeState
  const ids = { supplier: "", affiliate: "", product: "", listing: "" }

  beforeAll(async () => {
    ;({ prisma } = await import("@/lib/prisma"))
    ;({ runProcessTransfersJob: job } = await import("@/lib/transfers/process-transfers"))
    ;({ evaluateTransferReleaseForRole: rule } = await import("@/lib/order-transfer-gating"))
    ;({ handleStripeChargeRefunded: refunded } = await import("@/lib/stripe-charge-refunded"))
    await import("@/lib/stripe")
    fake = S.state as typeof fake
    const sup = await prisma.user.create({ data: { email: `${stamp}-s@affisell.test`, role: "SUPPLIER", name: "s", stripeAccountId: "acct_rr_s", referralCode: `${stamp}s` } as never })
    const aff = await prisma.user.create({ data: { email: `${stamp}-a@affisell.test`, role: "AFFILIATE", name: "a", stripeAccountId: "acct_rr_a", referralCode: `${stamp}a` } as never })
    const product = await prisma.product.create({ data: { supplierId: sup.id, name: "p", description: "d", basePriceCents: 10_000, commissionRate: 10 } })
    const listing = await prisma.affiliateProduct.create({ data: { affiliateId: aff.id, productId: product.id, sellingPriceCents: 13_000 } as never })
    Object.assign(ids, { supplier: sup.id, affiliate: aff.id, product: product.id, listing: listing.id })
  }, 120_000)
  afterAll(async () => {
    vi.useRealTimers()
    if (prisma) await prisma.$disconnect()
  })

  type Kind =
    | "unshipped"
    | "shipped"
    | "delivered_eligible"
    | "delivered_not_yet"
    | "refunded_mid"
    | "preexisting_transfer"
    | "closed_list_fails" // refunded after a run; Stripe's list errors for this order → held, never re-paid
    | "closed_other_leg_transfer" // closed; a transfer to ANOTHER account exists in the group → not adopted
  async function seed(kind: Kind, i: number, now: number) {
    const shipped = kind !== "unshipped"
    const delivered = !["unshipped", "shipped"].includes(kind)
    const o = await prisma.order.create({
      data: {
        productId: ids.product, affiliateProductId: ids.listing, supplierId: ids.supplier, affiliateId: ids.affiliate,
        customerEmail: `b-${stamp}-${kind}-${i}@affisell.test`, shippingAddress: { country: "FR" },
        stripeSessionId: `cs_${stamp}_${kind}_${i}`, stripePaymentIntentId: `pi_${stamp}_${kind}_${i}`, stripeChargeId: `ch_${stamp}_${kind}_${i}`,
        status: delivered ? "delivered" : shipped ? "shipped" : "paid",
        shippedAt: shipped ? new Date(now - 20 * DAY) : null,
        trackingNumber: shipped ? `TRK${i}${kind.length}` : null,
        deliveredAt: delivered ? new Date(now - (kind === "delivered_not_yet" ? 0 : 15 * DAY)) : null,
        deliveryConfirmedAt: delivered && kind !== "delivered_not_yet" ? new Date(now - 14 * DAY) : null,
        payoutEligibleAt: delivered ? new Date(kind === "delivered_not_yet" ? now + 30 * DAY : now - 7 * DAY) : null,
        payoutStatus: "PENDING", basePriceCents: 10_000, supplierPriceCents: 10_000, sellingPriceCents: 13_000,
        subtotalCents: 13_000, totalCents: 13_000, taxCents: 0, commissionCents: 1000, marginCents: 3000,
        affiliateMarginCents: 3000, affiliatePayoutCents: 1000, supplierPayoutCents: 7500,
      } as never,
    })
    await prisma.transferAttempt.createMany({
      data: [
        { orderId: o.id, role: "SUPPLIER", destination: "acct_rr_s", amountCents: 7500, status: "PENDING" },
        { orderId: o.id, role: "AFFILIATE", destination: "acct_rr_a", amountCents: 1000, status: "PENDING" },
      ] as never,
    })
    if (kind === "closed_other_leg_transfer") {
      // already tried once (attempt consumed); the group holds a transfer to someone else (never this leg's)
      await prisma.transferAttempt.updateMany({ where: { orderId: o.id, role: "AFFILIATE" }, data: { attempts: 1, errorCode: "earlier_error" } as never })
      fake.transfers.push({ id: `tr_other_${i}`, orderId: o.id, role: "OTHER_LEG", amount: 1000, destination: "acct_someone_else", transferGroup: o.id, createdAt: now - 2 * DAY })
      await prisma.order.update({ where: { id: o.id }, data: { status: "refunded", paymentSettlementStatus: "REFUNDED" } as never })
    }
    if (kind === "preexisting_transfer") {
      // money already left in an earlier run that crashed before recording it, more than 24 h ago
      fake.transfers.push({ id: `tr_pre_${i}`, orderId: o.id, role: "SUPPLIER", amount: 7500, destination: "acct_rr_s", transferGroup: o.id, createdAt: now - 3 * DAY })
    }
    return { id: o.id, kind, charge: `ch_${stamp}_${kind}_${i}` }
  }

  it("each leg is paid iff the production rule allows it, once, to the right account, never after a refund", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const t0 = Date.now()
    const kinds: Kind[] = ["unshipped", "shipped", "delivered_eligible", "delivered_not_yet", "refunded_mid", "preexisting_transfer", "closed_list_fails", "closed_other_leg_transfer"]
    const orders: Array<{ id: string; kind: Kind; charge: string }> = []
    for (const k of kinds) for (let i = 0; i < 6; i++) orders.push(await seed(k, i, t0))
    const closedAt = new Map<string, number>()
    for (const o of orders.filter((x) => x.kind === "closed_other_leg_transfer")) closedAt.set(o.id, t0)
    for (let r = 0; r < 8; r++) {
      vi.setSystemTime(t0 + r * 6 * 60_000 + (r >= 4 ? 25 * 3600_000 : 0))
      if (r === 1) {
        // the buyer is refunded in full between two runs (webhook + Stripe agree)
        for (const o of orders.filter((x) => x.kind === "refunded_mid" || x.kind === "closed_list_fails")) {
          const refund = { id: `re_${o.id}`, amount: 13_000, status: "succeeded", metadata: { orderId: o.id } }
          fake.refundsByCharge.set(o.charge, [{ id: refund.id, amount: refund.amount, status: refund.status, orderId: o.id }])
          if (o.kind === "closed_list_fails") fake.listFailGroups.add(o.id)
          closedAt.set(o.id, Date.now())
          // the PRODUCTION charge.refunded handler (refund rows, order closed, transfers reversed, clawback ledger)
          const out = await refunded({
            id: o.charge, object: "charge", amount: 13_000, amount_refunded: 13_000, refunded: true, currency: "eur",
            payment_intent: `pi_${o.charge.slice(3)}`, refunds: { object: "list", data: [refund], has_more: false },
          } as never)
          void out
        }
      }
      await Promise.all([job({ metric: "github" } as never), job({ metric: "vercel" } as never)])
    }
    const rows = await prisma.order.findMany({
      where: { id: { in: orders.map((o) => o.id) } },
      include: { transferAttempts: true },
    } as never) as unknown as Array<Record<string, unknown> & { id: string; transferAttempts: Array<Record<string, unknown>> }>
    const legs: LegView[] = rows.flatMap((o) =>
      o.transferAttempts.map((a) => ({
        orderId: o.id,
        role: String(a.role),
        status: String(a.status),
        amountCents: Number(a.amountCents),
        destination: String(a.destination),
        stripeTransferId: (a.stripeTransferId as string | null) ?? null,
        closedAt: closedAt.get(o.id) ?? null,
        eligible: closedAt.has(o.id)
          ? undefined
          : rule(a.role as "SUPPLIER" | "AFFILIATE", {
              status: String(o.status), usesAffisellAutoBuy: Boolean(o.usesAffisellAutoBuy), shippedAt: o.shippedAt as Date | null,
              trackingNumber: o.trackingNumber as string | null, deliveredAt: o.deliveredAt as Date | null,
              deliveryConfirmedAt: o.deliveryConfirmedAt as Date | null, deliveryConfirmedBy: o.deliveryConfirmedBy as string | null,
              payoutEligibleAt: o.payoutEligibleAt as Date | null, fulfillmentStatus: o.fulfillmentStatus as never,
            }).eligible,
      })),
    )
    // A leg kept on hold for a person (list failed) is the expected answer, not a loss: judged separately below.
    const heldForPerson = new Set(orders.filter((o) => o.kind === "closed_list_fails").map((o) => o.id))
    const inv = payoutInvariants(legs.filter((l) => !heldForPerson.has(l.orderId)), fake.transfers, fake.reversals)
    const report = oracleReport("payouts-real-rules-two-schedulers", 11, inv, { ...fake.counters, legs: legs.length, reversals: fake.reversals.length })
    const byKind = Object.fromEntries(
      kinds.map((k) => {
        const ids = new Set(orders.filter((o) => o.kind === k).map((o) => o.id))
        const ls = legs.filter((l) => ids.has(l.orderId))
        return [k, { paid: ls.filter((l) => fake.transfers.some((t) => t.orderId === l.orderId && t.role === l.role)).length, eligible: ls.filter((l) => l.eligible).length, legs: ls.length }]
      }),
    )
    console.log("[oracle real rules]", JSON.stringify({ verdict: report.verdict, invariants: inv.map((i) => `${i.id}=${i.count}`), byKind, counters: fake.counters }))
    for (const i of inv) expect(i, i.examples.join("; ")).toMatchObject({ count: 0 })
    // the pre-existing (unrecorded) supplier transfers were ADOPTED, not created again
    const pre = orders.filter((o) => o.kind === "preexisting_transfer")
    for (const o of pre) {
      const sup = legs.find((l) => l.orderId === o.id && l.role === "SUPPLIER")!
      expect(sup.stripeTransferId).toMatch(/^tr_pre_/)
    }
    // ambiguous Stripe on a closed order: nothing new created, leg not closed blindly, held with a trace
    for (const o of orders.filter((x) => x.kind === "closed_list_fails")) {
      const created = fake.transfers.filter((t) => t.orderId === o.id && t.createdAt >= closedAt.get(o.id)!)
      expect(created).toHaveLength(0)
      const att = await prisma.transferAttempt.findMany({ where: { orderId: o.id } })
      for (const a of att) {
        const paid = fake.transfers.some((t) => t.orderId === o.id && t.role === a.role)
        if (paid && a.status !== "SUCCESS") expect([a.status, a.errorCode]).toEqual(["PENDING", "CLOSE_SEARCH_FAILED"])
      }
    }
    // a transfer to someone else in the group is never adopted for this leg
    for (const o of orders.filter((x) => x.kind === "closed_other_leg_transfer")) {
      const aff = legs.find((l) => l.orderId === o.id && l.role === "AFFILIATE")!
      expect(aff.stripeTransferId).toBeNull()
      expect(aff.status).toBe("FAILED")
    }
    // the scenario really exercised both sides of the rule
    expect(byKind.unshipped.paid).toBe(0)
    expect(byKind.delivered_eligible.paid).toBeGreaterThan(0)
    vi.useRealTimers()
  })

  /**
   * Closed-order hardening (deterministic, no random faults): the money already left for the AFFILIATE leg (a lost
   * response recorded as an error), then a FULL refund arrives — twice (webhook replay), while two schedulers run.
   */
  it("closed order: adopt once, recover once, carry partial reversals, refuse a foreign currency, survive a failed reversal", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    const rate = fake.faultRate
    fake.faultRate = 0
    const now = Date.now()
    type Case = "replay_concurrent" | "partly_reversed" | "foreign_currency" | "reversal_fails"
    const cases: Case[] = ["replay_concurrent", "partly_reversed", "foreign_currency", "reversal_fails"]
    const made: Array<{ id: string; c: Case; charge: string; tr: string }> = []
    for (const c of cases) {
      const o = await seed("delivered_eligible", 100 + cases.indexOf(c), now)
      const tr = `tr_lost_${c}`
      fake.transfers.push({ id: tr, orderId: o.id, role: "AFFILIATE", amount: 1000, destination: "acct_rr_a", transferGroup: o.id, createdAt: now - 3600_000, currency: c === "foreign_currency" ? "gbp" : "eur" })
      if (c === "partly_reversed") fake.reversals.push({ id: "trr_pre", transferId: tr, amount: 400 })
      if (c === "reversal_fails") fake.reversalFailIds.add(tr)
      // as the job leaves it after a lost response: still PENDING, one attempt, an error, no transfer id
      await prisma.transferAttempt.updateMany({ where: { orderId: o.id, role: "AFFILIATE" }, data: { attempts: 1, errorCode: "StripeConnectionError", lastAttemptAt: new Date(now - 3600_000) } as never })
      made.push({ id: o.id, c, charge: o.charge, tr })
    }
    vi.setSystemTime(now + 10 * 60_000) // past the 5-minute lease
    const refundOf = (m: (typeof made)[number]) => {
      const refund = { id: `re_${m.id}`, amount: 13_000, status: "succeeded", metadata: { orderId: m.id } }
      fake.refundsByCharge.set(m.charge, [{ id: refund.id, amount: refund.amount, status: refund.status, orderId: m.id }])
      return refunded({
        id: m.charge, object: "charge", amount: 13_000, amount_refunded: 13_000, refunded: true, currency: "eur",
        payment_intent: `pi_${m.charge.slice(3)}`, refunds: { object: "list", data: [refund], has_more: false },
      } as never)
    }
    // the full refund webhook, delivered twice, racing two scheduler runs
    await Promise.allSettled([
      ...made.flatMap((m) => [refundOf(m), refundOf(m)]),
      job({ metric: "github" } as never),
      job({ metric: "vercel" } as never),
    ])
    for (const m of made) await refundOf(m) // late replay
    await Promise.all([job({ metric: "github" } as never), job({ metric: "vercel" } as never)])

    const out: Record<string, unknown> = {}
    for (const m of made) {
      const att = (await prisma.transferAttempt.findFirst({ where: { orderId: m.id, role: "AFFILIATE" } })) as unknown as {
        status: string; errorCode: string | null; stripeTransferId: string | null; reversedAmountCents: number
      }
      const transfers = fake.transfers.filter((t) => t.orderId === m.id && t.role === "AFFILIATE")
      const reversed = fake.reversals.filter((r) => r.transferId === m.tr).reduce((n, r) => n + r.amount, 0)
      out[m.c] = { status: att.status, code: att.errorCode, adopted: att.stripeTransferId, ledgerReversed: att.reversedAmountCents, stripeReversed: reversed, transfers: transfers.length }
      expect(transfers, `${m.c}: never a second transfer`).toHaveLength(1)
      expect(reversed, `${m.c}: never reversed beyond the transfer`).toBeLessThanOrEqual(1000)
      if (m.c === "replay_concurrent" || m.c === "partly_reversed") {
        expect(att).toMatchObject({ status: "SUCCESS", stripeTransferId: m.tr })
        expect(reversed, `${m.c}: recovered exactly once, in full`).toBe(1000)
      }
      if (m.c === "foreign_currency") {
        expect(att).toMatchObject({ status: "PENDING", errorCode: "CLOSE_TRANSFER_CURRENCY_MISMATCH", stripeTransferId: null })
        expect(reversed).toBe(0)
      }
      if (m.c === "reversal_fails") {
        // the truth is recorded (money left), recovery could not happen: visible, never silently closed
        expect(att).toMatchObject({ status: "SUCCESS", stripeTransferId: m.tr })
        expect(reversed).toBe(0)
        const o = (await prisma.order.findUnique({ where: { id: m.id } })) as unknown as { paymentSettlementStatus: string }
        out[m.c] = { ...(out[m.c] as object), settlement: o.paymentSettlementStatus }
      }
    }
    console.log("[oracle closed-order hardening]", JSON.stringify(out))
    fake.faultRate = rate
    vi.useRealTimers()
  })
})
