/**
 * The REAL payout job (lib/transfers/process-transfers.ts, `runProcessTransfersJob`) run by TWO schedulers at once
 * (GitHub Actions + Vercel Cron), on a REAL PostgreSQL, with faults injected in the Stripe calls. Only Stripe is faked,
 * with the behaviours the job relies on: a transfer exists once created even if the response is lost; an idempotency
 * key replays its first result for 24 h, refuses other parameters, and is FORGOTTEN after 24 h; `transfers.list`
 * filters by `transfer_group`. The measure is what a real Stripe account would show: transfers per leg.
 *
 * Faults per create call (seeded): ok · lost response (created, caller sees a connection error) · API error before
 * anything is created · slow call. Clock (JS Date only) moves past the 5-minute lease between rounds, and once past
 * Stripe's 24 h idempotency window, so a lost transfer can only be found by the job's own `transfers.list` adoption.
 * Positive control: the same rounds with a Stripe whose `transfers.list` returns nothing after the 24 h jump must
 * show double transfers — otherwise this test could not see them.
 *
 * Opt-in. CI (real engine): RUN_DB_TESTS=1 + DATABASE_URL_TEST (lib/testing/db-test-guard.ts).
 * Without the native engine (sandbox): REAL_JOB_PRISMA_CLIENT=<generated client with engineType "client">,
 * REAL_JOB_NODE_MODULES=<dir with @prisma/adapter-pg>, REAL_JOB_DATABASE_URL=<local throwaway DB>.
 */
import { createRequire } from "node:module"

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

import { dbTestsRequested, pointAtTestDatabase } from "@/lib/testing/db-test-guard"

const ADAPTER_MODE = Boolean(process.env.REAL_JOB_PRISMA_CLIENT)
const RUN = ADAPTER_MODE || dbTestsRequested()
if (RUN && !ADAPTER_MODE) pointAtTestDatabase()
if (ADAPTER_MODE && !/(\?|&)host=\/|@localhost[:/]|@127\.0\.0\.1[:/]/.test(process.env.REAL_JOB_DATABASE_URL ?? "")) {
  throw new Error("REAL_JOB_DATABASE_URL must be a LOCAL throwaway database")
}

vi.mock("server-only", () => ({}))
vi.mock("@sentry/nextjs", () => ({ captureMessage: vi.fn(), captureException: vi.fn() }))
vi.mock("@/lib/ops-webhook", () => ({ opsWebhookAlert: vi.fn(async () => {}) }))
vi.mock("@/lib/transfers/split-slack-alert", () => ({ alertSplitTransferFailed: vi.fn(async () => {}) }))
vi.mock("@/lib/legion/pay-referral-override", () => ({ payLegionOverrideForOrder: async () => ({ paid: false }) }))
vi.mock("@/lib/stripe-marketplace-commission-split", () => ({ assertTransfersActive: async () => {} }))
vi.mock("@/lib/order-transfer-gating", () => ({ evaluateTransferReleaseForRole: () => ({ eligible: true }) }))
vi.mock("@/lib/prisma", async (importOriginal) => {
  const dir = process.env.REAL_JOB_PRISMA_CLIENT
  if (!dir) return importOriginal()
  const req = createRequire(`${process.env.REAL_JOB_NODE_MODULES}/`)
  const { PrismaClient } = req(dir) as { PrismaClient: new (o: unknown) => unknown }
  const { PrismaPg } = req("@prisma/adapter-pg") as { PrismaPg: new (o: unknown) => unknown }
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.REAL_JOB_DATABASE_URL }) })
  return { prisma, default: prisma, fulfillmentPrisma: prisma }
})

type Fault = "ok" | "lost_response" | "error_before" | "slow"
const fake = vi.hoisted(() => ({
  transfers: [] as Array<{ id: string; orderId: string; role: string; amount: number; destination: string; transferGroup: string | null }>,
  keys: new Map<string, { body: string; id: string; at: number }>(),
  seed: 1,
  faultRate: 0.45,
  listBlindAfter: null as number | null, // positive control: list() sees nothing after this instant
  calls: { create: 0, lost: 0, errorBefore: 0 },
}))
const rnd = () => ((fake.seed = (fake.seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
function pickFault(): Fault {
  const r = rnd()
  if (r > fake.faultRate) return "ok"
  return r < fake.faultRate / 3 ? "lost_response" : r < (2 * fake.faultRate) / 3 ? "error_before" : "slow"
}
const IDEMPOTENCY_MS = 24 * 3600 * 1000
vi.mock("@/lib/stripe", () => ({
  getStripeClient: () => ({
    paymentIntents: { retrieve: async (id: string) => ({ id, status: "succeeded", latest_charge: `ch_${id}` }) },
    accounts: { retrieve: async () => ({ capabilities: { transfers: "active" } }) },
    charges: { retrieve: async (id: string) => ({ id, status: "succeeded", captured: true, disputed: false, currency: "eur" }) },
    refunds: { list: () => ({ async *[Symbol.asyncIterator]() {} }) },
    disputes: { list: () => ({ async *[Symbol.asyncIterator]() {} }) },
    transfers: {
      list: async (q: { transfer_group?: string }) => ({
        data:
          fake.listBlindAfter !== null && Date.now() >= fake.listBlindAfter
            ? []
            : fake.transfers
                .filter((t) => t.transferGroup === q.transfer_group)
                .map((t) => ({ id: t.id, amount: t.amount, destination: t.destination, reversed: false, metadata: { orderId: t.orderId, role: t.role } })),
        has_more: false,
      }),
      create: async (params: Record<string, unknown>, opts: { idempotencyKey: string }) => {
        fake.calls.create++
        const fault = pickFault()
        await new Promise((r) => setTimeout(r, fault === "slow" ? 40 : 5)) // interleave concurrent runs
        if (fault === "error_before") {
          fake.calls.errorBefore++
          throw Object.assign(new Error("api_error"), { type: "StripeAPIError", statusCode: 500 })
        }
        const body = JSON.stringify(params)
        const seen = fake.keys.get(opts.idempotencyKey)
        if (seen && Date.now() - seen.at < IDEMPOTENCY_MS) {
          if (seen.body !== body) throw Object.assign(new Error("idempotency"), { type: "StripeIdempotencyError", statusCode: 400 })
          return { id: seen.id }
        }
        const meta = (params.metadata ?? {}) as Record<string, string>
        const id = `tr_two_${fake.transfers.length + 1}`
        fake.transfers.push({
          id,
          orderId: String(meta.orderId),
          role: String(meta.role).toUpperCase(),
          amount: Number(params.amount),
          destination: String(params.destination),
          transferGroup: (params.transfer_group as string | undefined) ?? null,
        })
        fake.keys.set(opts.idempotencyKey, { body, id, at: Date.now() })
        if (fault === "lost_response") {
          fake.calls.lost++
          throw Object.assign(new Error("connection lost"), { type: "StripeConnectionError" })
        }
        return { id }
      },
    },
  }),
}))

const stamp = `two${Date.now().toString(36)}`

describe.skipIf(!RUN)("payout job — two schedulers, faults, real PostgreSQL", { timeout: 300_000 }, () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"]
  let job: (typeof import("@/lib/transfers/process-transfers"))["runProcessTransfersJob"]
  const ids = { supplier: "", affiliate: "", product: "", listing: "" }

  beforeAll(async () => {
    ;({ prisma } = await import("@/lib/prisma"))
    ;({ runProcessTransfersJob: job } = await import("@/lib/transfers/process-transfers"))
    const supplier = await prisma.user.create({ data: { email: `${stamp}-s@affisell.test`, role: "SUPPLIER", name: "s", stripeAccountId: "acct_two_s", referralCode: `${stamp}s` } as never })
    const affiliate = await prisma.user.create({ data: { email: `${stamp}-a@affisell.test`, role: "AFFILIATE", name: "a", stripeAccountId: "acct_two_a", referralCode: `${stamp}a` } as never })
    const product = await prisma.product.create({ data: { supplierId: supplier.id, name: "p", description: "d", basePriceCents: 10_000, commissionRate: 10 } })
    const listing = await prisma.affiliateProduct.create({ data: { affiliateId: affiliate.id, productId: product.id, sellingPriceCents: 13_000 } as never })
    Object.assign(ids, { supplier: supplier.id, affiliate: affiliate.id, product: product.id, listing: listing.id })
  }, 120_000)

  afterAll(async () => {
    vi.useRealTimers()
    if (prisma) await prisma.$disconnect()
  })

  async function seed(tag: string, n: number) {
    const orderIds: string[] = []
    for (let i = 0; i < n; i++) {
      const o = await prisma.order.create({
        data: {
          productId: ids.product, affiliateProductId: ids.listing, supplierId: ids.supplier, affiliateId: ids.affiliate,
          customerEmail: `b-${stamp}-${tag}-${i}@affisell.test`, shippingAddress: { country: "FR" },
          stripeSessionId: `cs_${stamp}_${tag}_${i}`, stripePaymentIntentId: `pi_${stamp}_${tag}_${i}`, stripeChargeId: `ch_${stamp}_${tag}_${i}`,
          status: "shipped", payoutStatus: "PENDING", basePriceCents: 10_000, supplierPriceCents: 10_000, sellingPriceCents: 13_000,
          subtotalCents: 13_000, totalCents: 13_000, taxCents: 0, commissionCents: 1000, marginCents: 3000,
          affiliateMarginCents: 3000, affiliatePayoutCents: 1000, supplierPayoutCents: 7500,
        } as never,
      })
      orderIds.push(o.id)
      await prisma.transferAttempt.createMany({
        data: [
          { orderId: o.id, role: "SUPPLIER", destination: "acct_two_s", amountCents: 7500, status: "PENDING" },
          { orderId: o.id, role: "AFFILIATE", destination: "acct_two_a", amountCents: 1000, status: "PENDING" },
        ] as never,
      })
    }
    return orderIds
  }

  /** Rounds of two concurrent schedulers; the JS clock jumps past the lease each round, past 24 h at round 3. */
  async function rounds(orderIds: string[], n: number) {
    const t0 = Date.now()
    for (let r = 0; r < n; r++) {
      vi.setSystemTime(t0 + r * 6 * 60_000 + (r >= 3 ? 25 * 3600_000 : 0))
      await Promise.all([job({ metric: "github" } as never), job({ metric: "vercel" } as never)])
    }
    const attempts = await prisma.transferAttempt.findMany({ where: { orderId: { in: orderIds } } })
    const legs = attempts.map((a) => {
      const paid = fake.transfers.filter((t) => t.orderId === a.orderId && t.role === a.role)
      return { status: a.status, transferId: a.stripeTransferId, paid: paid.map((p) => p.id), attempts: a.attempts }
    })
    return {
      legs: legs.length,
      doubles: legs.filter((l) => l.paid.length > 1).length,
      paidAndRecorded: legs.filter((l) => l.paid.length === 1 && l.status === "SUCCESS" && l.transferId === l.paid[0]).length,
      successWrongOrMissingTransfer: legs.filter((l) => l.status === "SUCCESS" && !l.paid.includes(l.transferId ?? "")).length,
      paidButNotSuccess: legs.filter((l) => l.paid.length > 0 && l.status !== "SUCCESS").map((l) => `${l.status}/${l.attempts}`),
      unpaid: legs.filter((l) => l.paid.length === 0).map((l) => `${l.status}/${l.attempts}`),
    }
  }

  it("two schedulers + lost responses + errors + slow calls + lease expiry + 24 h idempotency expiry: no leg paid twice", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    fake.seed = 7
    const orderIds = await seed("main", 30)
    const r = await rounds(orderIds, 8)
    console.log("[two-schedulers real job]", JSON.stringify({ ...r, calls: fake.calls }))
    expect(r.doubles).toBe(0)
    expect(r.successWrongOrMissingTransfer).toBe(0)
    // every paid leg ends recorded with ITS transfer, unless retries ran out first (FAILED, still never paid twice)
    for (const s of r.paidButNotSuccess) expect(s).toMatch(/^FAILED\//)
    vi.useRealTimers()
  })

  it("POSITIVE CONTROL: if Stripe's list stopped showing the lost transfers after 24 h, the test SEES double transfers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    fake.transfers.length = 0
    fake.keys.clear()
    fake.seed = 7
    fake.faultRate = 0.6
    const orderIds = await seed("ctrl", 30)
    fake.listBlindAfter = Date.now() + 3 * 6 * 60_000 + 25 * 3600_000 - 1
    const r = await rounds(orderIds, 8)
    console.log("[two-schedulers positive control]", JSON.stringify({ doubles: r.doubles, legs: r.legs }))
    expect(r.doubles).toBeGreaterThan(0)
    fake.listBlindAfter = null
    fake.faultRate = 0.45
    vi.useRealTimers()
  })
})
