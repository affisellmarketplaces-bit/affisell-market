import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Session B review of #35: AutoDS auto-order (`/auto-order/order/create-external` — AutoDS BUYS from the source
 * marketplace with the account's payment method) was outside the central supplier-purchase lock. It ran whenever
 * AUTODS_API_KEY was set, re-POSTed after a timeout / 5xx on the next trigger (possible duplicate purchase), and
 * checked `status = 'paid'` only. It now goes through the guard (channel `autods`, closed by default).
 */
type OrderRow = {
  id: string
  status: string
  paymentSettlementStatus: string
  autodsOrderId: string | null
  autodsStatus: string | null
  listingKindSnapshot: string | null
  quantity: number
  variantLabel: string | null
  customerEmail: string
  customerPhone: string | null
  sellingPriceCents: number
  shippingAddress: unknown
  product: Record<string, unknown>
}
const st = vi.hoisted(() => ({ order: null as OrderRow | null, posts: 0, answer: { status: 201, body: { id: "ADS-1" } } as { status: number; body: unknown } | "throw" }))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async () => st.order),
      updateMany: vi.fn(async ({ where }: { where: { autodsOrderId: null; status: string } }) => {
        if (!st.order || st.order.autodsOrderId || st.order.status !== where.status) return { count: 0 }
        st.order.autodsStatus = "PENDING"
        return { count: 1 }
      }),
      update: vi.fn(async ({ data }: { data: Partial<OrderRow> }) => {
        Object.assign(st.order!, data)
        return st.order
      }),
    },
  },
}))

const { setSupplierPurchaseClaimStoreForTests } = await import("@/lib/supplier-purchase/guard.server")
const { memoryClaimStore } = await import("@/lib/supplier-purchase/memory-claim-store")
const { submitPaidOrderToAutoDS } = await import("@/lib/autods/submit-paid-order")

const OPEN = {
  SUPPLIER_PURCHASES_ENABLED: "true",
  SUPPLIER_PURCHASE_CHANNELS: "autods",
  SUPPLIER_PURCHASE_DAILY_LIMITS: "autods=unlimited",
}
const saved = { ...process.env }
let orders: Map<string, { status: string; paymentSettlementStatus: string }>

function paidOrder(): OrderRow {
  return {
    id: "o1",
    status: "paid",
    paymentSettlementStatus: "PAID",
    autodsOrderId: null,
    autodsStatus: null,
    listingKindSnapshot: "PHYSICAL",
    quantity: 1,
    variantLabel: null,
    customerEmail: "b@example.com",
    customerPhone: null,
    sellingPriceCents: 2000,
    shippingAddress: { name: "Ann Lee", line1: "1 rue A", city: "Aix", postal_code: "13100", country: "FR" },
    product: {
      name: "Lamp",
      sourceProductId: "SRC-1",
      sourceSkuId: null,
      sourceUrl: null,
      supplierSku: null,
      supplierWholesaleCents: 800,
      basePriceCents: 1000,
      importSource: "autods",
    },
  }
}

beforeEach(() => {
  process.env.AUTODS_API_KEY = "k"
  process.env.AUTODS_STORE_ID = "7"
  st.order = paidOrder()
  st.posts = 0
  st.answer = { status: 201, body: { id: "ADS-1" } }
  orders = new Map([["o1", { status: "paid", paymentSettlementStatus: "PAID" }]])
  setSupplierPurchaseClaimStoreForTests(memoryClaimStore({}, orders))
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      st.posts += 1
      if (st.answer === "throw") throw new Error("socket hang up")
      const a = st.answer
      return { status: a.status, json: async () => a.body } as unknown as Response
    }),
  )
})
afterEach(() => {
  process.env = { ...saved }
  setSupplierPurchaseClaimStoreForTests(null)
  vi.unstubAllGlobals()
})

describe("AutoDS auto-order goes through the supplier-purchase lock", () => {
  it("closed by default: AUTODS_API_KEY alone no longer buys", async () => {
    const r = await submitPaidOrderToAutoDS("o1")
    expect(r).toMatchObject({ ok: false, error: "supplier_purchase_blocked:master_switch_absent", retryable: false })
    expect(st.posts).toBe(0)
    expect(st.order!.autodsStatus).toBeNull()
  })

  it("open: placed once; a replay gets the stored id, nothing re-sent", async () => {
    Object.assign(process.env, OPEN)
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: true, autodsOrderId: "ADS-1" })
    st.order!.autodsOrderId = null // even if the order row lost it, the claim remembers
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: true, autodsOrderId: "ADS-1", alreadyExists: true })
    expect(st.posts).toBe(1)
  })

  it("timeout / 5xx → uncertain, NEVER re-POSTed by the next trigger (it used to be: duplicate purchase risk)", async () => {
    Object.assign(process.env, OPEN)
    st.answer = "throw"
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: false, retryable: false })
    st.answer = { status: 201, body: { id: "ADS-2" } }
    const again = await submitPaidOrderToAutoDS("o1")
    expect(again).toMatchObject({ ok: false, error: expect.stringContaining("in_flight_or_uncertain") })
    expect(st.posts).toBe(1)
  })

  it("a 4xx (nothing created) may be tried again; 429 stays retryable", async () => {
    Object.assign(process.env, OPEN)
    st.answer = { status: 429, body: {} }
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: false, error: "autods_http_429", retryable: true })
    st.order!.autodsStatus = null
    st.answer = { status: 201, body: { id: "ADS-3" } }
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: true, autodsOrderId: "ADS-3" })
    expect(st.posts).toBe(2)
  })

  it("order refunded / disputed (money state, not just status) → no purchase", async () => {
    Object.assign(process.env, OPEN)
    orders.set("o1", { status: "paid", paymentSettlementStatus: "REFUND_PENDING_CLAWBACK" })
    const r = await submitPaidOrderToAutoDS("o1")
    expect(r).toMatchObject({ ok: false, error: "supplier_purchase_blocked:order_not_purchasable" })
    expect(st.posts).toBe(0)
  })
})
