import { beforeEach, describe, expect, it, vi } from "vitest"

import { baseOrderRow, createFakeOrderDb } from "./helpers/fake-order-db"
import { ordersBlockingSupplierPurchase, SUPPLIER_ORDERABLE_STATUS_SPELLINGS } from "@/lib/orders/order-write-guard"
import { recordSupplierOrderPlaced } from "@/lib/orders/supplier-order-record.server"

/**
 * State machine step 4 — "the supplier order is placed" (AliExpress DS fulfil, auto-buy, dry run) through
 * `recordSupplierOrderPlaced`, and the AliExpress fulfil writer end to end. Before step 4 the three writers did
 * `order.update({ status: "fulfilling" })` with no money condition: a replay re-opened a refunded order, a refund that
 * landed during the AliExpress call was overwritten, a shipped order went back to "fulfilling".
 */

const fake = vi.hoisted(() => ({ db: null as null | ReturnType<typeof import("./helpers/fake-order-db").createFakeOrderDb> }))
const hooks = vi.hoisted(() => ({ onPlace: null as null | (() => void), placeCalls: 0, alerts: [] as string[], logs: [] as unknown[] }))

vi.mock("@/lib/prisma", () => ({
  get prisma() {
    const c = fake.db!.client as Record<string, unknown> & { $transaction: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> }
    const withLog = {
      ...c,
      fulfillmentLog: { upsert: async (a: unknown) => void hooks.logs.push(a) },
    }
    return { ...withLog, $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(withLog) }
  },
}))
vi.mock("@/lib/aliexpress-ds-create-order", () => ({
  createAliExpressDsOrder: async () => {
    hooks.placeCalls += 1
    hooks.onPlace?.()
    return { ok: true, aliexpressOrderId: "AE-NEW-1", trackingPreview: null }
  },
}))
vi.mock("@/lib/aliexpress-mapping", () => ({ summarizeAddressForLog: () => ({}) }))
vi.mock("@/lib/fulfillment/resolve-supplier-sku", () => ({ resolveSupplierSkuForOrder: () => ({ aeSkuId: "sku-1" }) }))
vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: async (t: string) => {
    hooks.alerts.push(t)
    return { slack: false, discord: false }
  },
}))

import { fulfillAffisellOrderWithAliExpress } from "@/lib/aliexpress-fulfill-order"

function aeRow(over: Record<string, unknown> = {}) {
  return baseOrderRow({
    quantity: 1,
    variantLabel: null,
    autoBuyLog: null,
    product: {
      name: "Lamp",
      supplierLink: { isActive: true, aeProductId: "ae-p", aeSkuId: "sku-1", aePriceCents: 500, aeShippingCents: 0, variantMappings: [] },
      productVariants: [],
    },
    ...over,
  })
}

beforeEach(() => {
  fake.db = createFakeOrderDb()
  hooks.onPlace = null
  hooks.placeCalls = 0
  hooks.alerts = []
  hooks.logs = []
})

describe("recordSupplierOrderPlaced — decided in the statement, over the whole status × settlement grid", () => {
  const STATUSES = ["paid", "Paid", "PAID", "preparing", "fulfilling", "shipped", "delivered", "completed", "refunded", "cancelled", "disputed", "pending", ""]
  const SETTLEMENTS = ["PENDING", "PAID", "PARTIALLY_REFUNDED", "SETTLED", "REFUNDED", "REFUND_PENDING_CLAWBACK", "CANCELLED"]

  it.each(STATUSES.flatMap((s) => SETTLEMENTS.map((p) => [s, p] as const)))("status %j / settlement %s", async (status, settlement) => {
    fake.db!.seed(baseOrderRow({ status, paymentSettlementStatus: settlement }))
    const out = await recordSupplierOrderPlaced(fake.db!.client as never, {
      orderId: "o1",
      supplierOrderId: "AE-1",
      facts: { fulfillmentStatus: "ORDERED" },
    })
    const blocked = ordersBlockingSupplierPurchase([{ id: "o1", status, paymentSettlementStatus: settlement }])[0]
    const mayMove = !blocked && SUPPLIER_ORDERABLE_STATUS_SPELLINGS.includes(status)
    const row = fake.db!.row()
    // G3/G4: the settlement is never touched.
    expect(row.paymentSettlementStatus).toBe(settlement)
    // The purchase is a fact: the id is always kept (none was stored).
    expect(row.supplierOrderId).toBe("AE-1")
    if (mayMove) {
      expect(out).toEqual({ kind: "fulfilling" })
      expect(row.status).toBe("fulfilling")
      expect(row.fulfillmentStatus).toBe("ORDERED")
    } else {
      // G1 / no regression: closed, never-paid, disputed or further along → status and fulfilment status untouched.
      expect(row.status).toBe(status)
      expect(row.fulfillmentStatus).toBe("UNFULFILLED")
      expect(out.kind).toBe(blocked ? "order_closed" : "status_kept")
    }
  })

  it("never replaces ANOTHER supplier order id (two purchases stay visible)", async () => {
    fake.db!.seed(baseOrderRow({ status: "refunded", paymentSettlementStatus: "REFUNDED", supplierOrderId: "AE-OLD" }))
    const out = await recordSupplierOrderPlaced(fake.db!.client as never, { orderId: "o1", supplierOrderId: "AE-NEW", facts: {} })
    expect(out).toEqual({ kind: "order_closed", reason: "order_closed", supplierOrderIdKept: false })
    expect(fake.db!.row().supplierOrderId).toBe("AE-OLD")
  })
})

describe("AliExpress DS fulfil (step 4)", () => {
  it("normal path: bought, fulfilling, log BOUGHT", async () => {
    fake.db!.seed(aeRow())
    const r = await fulfillAffisellOrderWithAliExpress("o1")
    expect(r).toMatchObject({ ok: true, aliexpressOrderId: "AE-NEW-1" })
    expect(fake.db!.row()).toMatchObject({ status: "fulfilling", supplierOrderId: "AE-NEW-1", fulfillmentStatus: "ORDERED" })
    expect(hooks.logs).toHaveLength(1)
  })

  it("refund landing DURING the AliExpress call: NOT re-opened, id kept as a fact, ops alerted, error order_closed", async () => {
    fake.db!.seed(aeRow())
    hooks.onPlace = () => Object.assign(fake.db!.row(), { status: "refunded", paymentSettlementStatus: "REFUNDED" })
    const r = await fulfillAffisellOrderWithAliExpress("o1")
    expect(r).toEqual({ ok: false, error: "order_closed", orderId: "o1" })
    expect(fake.db!.row()).toMatchObject({ status: "refunded", paymentSettlementStatus: "REFUNDED", supplierOrderId: "AE-NEW-1" })
    expect(hooks.alerts.some((a) => a.includes("AE-NEW-1") && a.includes("Cancel it at the supplier"))).toBe(true)
  })

  it.each([
    ["refunded", { status: "refunded", paymentSettlementStatus: "REFUNDED" }, "order_closed"],
    ["settlement refunded, status paid", { paymentSettlementStatus: "REFUNDED" }, "order_closed"],
    ["disputed", { status: "disputed" }, "dispute_open"],
    ["never paid", { status: "pending", paymentSettlementStatus: "PENDING" }, "order_unpaid"],
  ])("%s order: AliExpress is never even called", async (_l, over, error) => {
    fake.db!.seed(aeRow(over))
    const r = await fulfillAffisellOrderWithAliExpress("o1")
    expect(r).toMatchObject({ ok: false, error })
    expect(hooks.placeCalls).toBe(0)
  })

  it("replay of an auto-buy purchase on a REFUNDED order: status kept, id recorded, alert, ok:false (the old code wrote 'fulfilling')", async () => {
    fake.db!.seed(aeRow({ status: "refunded", paymentSettlementStatus: "REFUNDED", autoBuyLog: { id: "l1", aeOrderId: "AE-REPLAY", status: "BOUGHT" } }))
    const r = await fulfillAffisellOrderWithAliExpress("o1")
    expect(r).toMatchObject({ ok: false, error: "order_closed" })
    expect(fake.db!.row()).toMatchObject({ status: "refunded", supplierOrderId: "AE-REPLAY" })
    expect(hooks.placeCalls).toBe(0)
    expect(hooks.alerts).toHaveLength(1)
  })

  it("replay on an order already SHIPPED: never moved back to 'fulfilling'", async () => {
    fake.db!.seed(aeRow({ status: "shipped", shippedAt: new Date(0), fulfillmentStatus: "SHIPPED", autoBuyLog: { id: "l1", aeOrderId: "AE-REPLAY", status: "BOUGHT" } }))
    const r = await fulfillAffisellOrderWithAliExpress("o1")
    expect(r).toMatchObject({ ok: true, alreadyFulfilled: true })
    expect(fake.db!.row()).toMatchObject({ status: "shipped", fulfillmentStatus: "SHIPPED", supplierOrderId: "AE-REPLAY" })
  })
})
