import { beforeEach, describe, expect, it, vi } from "vitest"

import { baseOrderRow, createFakeOrderDb } from "./helpers/fake-order-db"

/**
 * Step 4 — auto-buy END TO END, locally: `processAutoBuyFulfillmentLog` runs for real (rate limit → log → money check →
 * SKU → card → DS purchase → record → transfer release). Everything that would leave the machine is faked at its module
 * boundary: NO real card is issued, NO AliExpress call is made, NO refund is started. The order table evaluates the
 * real where clauses (fake throws on an unconditional order.update).
 */

const fake = vi.hoisted(() => ({
  db: null as null | ReturnType<typeof import("./helpers/fake-order-db").createFakeOrderDb>,
  log: null as null | Record<string, unknown>,
  dryRun: false,
  onPlace: null as null | (() => void),
  calls: { cards: 0, frozen: 0, place: 0, refunds: 0, releases: [] as string[], alerts: [] as string[] },
}))

function logWithOrder() {
  const r = fake.db!.row()
  return { ...fake.log!, order: { ...r } }
}

vi.mock("@/lib/prisma", () => ({
  get prisma() {
    const c = fake.db!.client as Record<string, unknown>
    const fulfillmentLog = {
      findUnique: async () => logWithOrder(),
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(fake.log!, data),
      count: async () => 0,
    }
    const p = { ...c, fulfillmentLog }
    return { ...p, $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(p) }
  },
}))
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }))
vi.mock("@/lib/aliexpress-open-api", () => ({ AliExpressClient: { isConfigured: () => false } }))
vi.mock("@/lib/fulfillment/ae-dry-run", () => ({ isAeDryRun: () => fake.dryRun }))
vi.mock("@/lib/supplier-purchase/policy", () => ({
  supplierPurchaseDecision: () => ({ allowed: true }),
  anySupplierPurchaseAllowed: () => true,
}))
vi.mock("@/lib/supplier-purchase/guard.server", () => ({ isSupplierPurchaseGuardError: () => false }))
vi.mock("@/lib/fulfillment/bullmq/auto-buy.queue", () => ({ enqueueAutoBuyJob: vi.fn(async () => {}) }))
vi.mock("@/lib/fulfillment/rate-limit", () => ({ acquireAutoBuyRateLimit: async () => ({ ok: true }) }))
vi.mock("@/lib/fulfillment/stripe-issuing-card", () => ({
  autoBuyCardAmountCents: (a: number, b: number) => a + b,
  createAutoBuyVirtualCard: async () => {
    fake.calls.cards += 1
    return { ok: true, cardId: "ic_test", number: "4000", expMonth: 1, expYear: 2030, cvc: "000" }
  },
  freezeAutoBuyVirtualCard: async () => void (fake.calls.frozen += 1),
  loadAutoBuyVirtualCardSecrets: async () => ({ ok: false }),
}))
vi.mock("@/lib/fulfillment/ae-ds-order", () => ({
  placeAliExpressDsOrder: async () => {
    fake.calls.place += 1
    fake.onPlace?.()
    return { ok: true, aeOrderId: "AE-AUTO-1" }
  },
}))
vi.mock("@/lib/fulfillment/resolve-supplier-sku", () => ({
  resolveSupplierSkuForOrder: () => ({ aeSkuId: "sku-1", aePriceCents: 500, aeShippingCents: 100, source: "link" }),
}))
vi.mock("@/lib/fulfillment/resolve-manual-supplier-sku", () => ({ resolveManualSupplierSku: () => null }))
vi.mock("@/lib/fulfillment/merge-ae-variant-mapping", () => ({ mergeAeVariantMappingForOrder: () => ({ mapping: {} }) }))
vi.mock("@/lib/marketplace-refund-pipeline", () => ({
  initiateMarketplaceRefundPipeline: async () => {
    fake.calls.refunds += 1
    return { ok: true }
  },
}))
vi.mock("@/lib/emails/notify-order-cancelled", () => ({ notifyOrderCancelled: vi.fn(async () => {}) }))
vi.mock("@/lib/trigger-order-transfer-release", () => ({ triggerOrderTransferRelease: (id: string) => void fake.calls.releases.push(id) }))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: async (t: string) => {
    fake.calls.alerts.push(t)
    return { slack: false, discord: false }
  },
}))

import { processAutoBuyFulfillmentLog } from "@/lib/fulfillment/auto-buy"

function seed(over: Record<string, unknown> = {}) {
  fake.db!.seed(
    baseOrderRow({
      quantity: 1,
      totalCents: 2000,
      sellingPriceCents: 2000,
      supplierFeeCents: 0,
      affiliateFeeCents: 0,
      aeWholesaleCents: null,
      product: {
        name: "Lamp",
        autoBuyEnabled: true,
        autoFulfill: false,
        supplierSku: null,
        supplierWholesaleCents: null,
        variantMapping: null,
        productVariants: [],
        sourceUrl: null,
        supplierLink: { isActive: true, autoBuyEnabled: true, aeProductId: "ae-p", aeSkuId: "sku-1", aePriceCents: 500, aeShippingCents: 100, aeUrl: "https://ae.test/p", variantMappings: [] },
      },
      ...over,
    }),
  )
}

beforeEach(() => {
  fake.db = createFakeOrderDb()
  fake.log = { id: "fl_1", orderId: "o1", status: "PENDING", attempts: 0, virtualCardId: null }
  fake.dryRun = false
  fake.onPlace = null
  fake.calls = { cards: 0, frozen: 0, place: 0, refunds: 0, releases: [], alerts: [] }
})

describe("auto-buy end to end (local, nothing real) — step 4", () => {
  it("legitimate purchase: card → DS order → order 'fulfilling' with the AliExpress id → log BOUGHT → transfer release", async () => {
    seed()
    await processAutoBuyFulfillmentLog("fl_1")
    expect(fake.calls).toMatchObject({ cards: 1, place: 1, frozen: 1, refunds: 0, releases: ["o1"] }) // single-use card frozen after the purchase
    expect(fake.db!.row()).toMatchObject({ status: "fulfilling", supplierOrderId: "AE-AUTO-1", fulfillmentStatus: "ORDERED", aeWholesaleCents: 500 })
    expect(fake.log).toMatchObject({ status: "BOUGHT", aeOrderId: "AE-AUTO-1" })
  })

  it("refund recorded WHILE AliExpress buys: order stays refunded, the AliExpress id is kept as a fact, ops alerted, NO transfer release", async () => {
    seed()
    fake.onPlace = () => Object.assign(fake.db!.row(), { status: "refunded", paymentSettlementStatus: "REFUNDED" })
    await processAutoBuyFulfillmentLog("fl_1")
    expect(fake.db!.row()).toMatchObject({ status: "refunded", paymentSettlementStatus: "REFUNDED", supplierOrderId: "AE-AUTO-1" })
    expect(fake.calls.releases).toEqual([])
    expect(fake.calls.alerts.some((a) => a.includes("AE-AUTO-1") && a.includes("Cancel it at the supplier"))).toBe(true)
    expect(fake.log!.status).toBe("BOUGHT") // the purchase happened: the log says so
  })

  it.each([
    ["refunded", { status: "refunded", paymentSettlementStatus: "REFUNDED" }, "order_closed"],
    ["disputed", { status: "disputed" }, "dispute_open"],
    ["never paid", { status: "pending", paymentSettlementStatus: "PENDING" }, "order_unpaid"],
  ])("%s before it starts: NO card, NO AliExpress call, NO refund pipeline, log FAILED (terminal)", async (_l, over, reason) => {
    seed(over)
    await processAutoBuyFulfillmentLog("fl_1")
    expect(fake.calls).toMatchObject({ cards: 0, place: 0, refunds: 0, releases: [] })
    expect(fake.log).toMatchObject({ status: "FAILED", errorMsg: `ORDER_NOT_PURCHASABLE:${reason}` })
    expect(fake.db!.row().status).toBe(over.status ?? "paid")
  })

  it("dry run on a healthy order: no card, no purchase, order 'fulfilling' with a DRY_RUN id", async () => {
    seed()
    fake.dryRun = true
    await processAutoBuyFulfillmentLog("fl_1")
    expect(fake.calls).toMatchObject({ cards: 0, place: 0 })
    expect(String(fake.db!.row().supplierOrderId)).toMatch(/^DRY_RUN_/)
    expect(fake.db!.row().status).toBe("fulfilling")
  })

  it("order already shipped by another path: never moved back to 'fulfilling'", async () => {
    seed({ status: "shipped", shippedAt: new Date(0), fulfillmentStatus: "SHIPPED" })
    await processAutoBuyFulfillmentLog("fl_1")
    expect(fake.db!.row()).toMatchObject({ status: "shipped", fulfillmentStatus: "SHIPPED", supplierOrderId: "AE-AUTO-1" })
  })
})
