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
const st = vi.hoisted(() => ({
  order: null as OrderRow | null,
  posts: 0,
  answer: { status: 201, body: { id: "ADS-1" } } as { status: number; body: unknown } | "throw",
  answers: [] as Array<{ status: number; body: unknown }>,
  onPost: null as null | (() => void),
  onUpdate: null as null | (() => void),
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    order: {
      findUnique: vi.fn(async () => st.order),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<OrderRow> }) => {
        const { matchesWhere } = await import("@/lib/orders/where-eval")
        if (!st.order || !matchesWhere(st.order as unknown as Record<string, unknown>, where)) return { count: 0 }
        Object.assign(st.order, data)
        return { count: 1 }
      }),
      update: vi.fn(async ({ data }: { data: Partial<OrderRow> }) => {
        Object.assign(st.order!, data)
        st.onUpdate?.()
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
  st.answers = []
  st.onPost = null
  st.onUpdate = null
  orders = new Map([["o1", { status: "paid", paymentSettlementStatus: "PAID" }]])
  setSupplierPurchaseClaimStoreForTests(memoryClaimStore({}, orders))
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      st.posts += 1
      st.onPost?.()
      if (st.answer === "throw") throw new Error("socket hang up")
      const a = st.answers.shift() ?? st.answer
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

describe("A's cross-review of #76 — D1 ambiguous answers, D2 UNCERTAIN, D3 refund during the call", () => {
  it.each([408, 409, 425, 499, 302, 418])("HTTP %i is UNCERTAIN: autodsStatus UNCERTAIN (not FAILED), never sent again", async (code) => {
    Object.assign(process.env, OPEN)
    st.answers = [{ status: code, body: {} }]
    const r = await submitPaidOrderToAutoDS("o1")
    expect(r).toMatchObject({ ok: false, error: `uncertain:autods_http_${code}`, retryable: false })
    expect(st.order!.autodsStatus).toBe("UNCERTAIN")
    expect(st.order!.autodsOrderId).toBeNull()
    st.order!.autodsStatus = null // even if someone clears the row, the CLAIM stays uncertain
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: false, error: expect.stringContaining("in_flight_or_uncertain") })
    expect(st.posts).toBe(1)
  })

  it("408 then 201 (A's probe P1): ONE send only — it used to send twice", async () => {
    Object.assign(process.env, OPEN)
    st.answers = [{ status: 408, body: {} }, { status: 201, body: { id: "ADS-9" } }]
    await submitPaidOrderToAutoDS("o1")
    const second = await submitPaidOrderToAutoDS("o1")
    expect(second.ok).toBe(false)
    expect(st.posts).toBe(1)
  })

  it.each([400, 401, 403, 404, 422])("HTTP %i is a definitive refusal: FAILED, may be claimed again", async (code) => {
    Object.assign(process.env, OPEN)
    st.answers = [{ status: code, body: {} }, { status: 201, body: { id: "ADS-4" } }]
    expect((await submitPaidOrderToAutoDS("o1")).ok).toBe(false)
    expect(st.order!.autodsStatus).toBe("FAILED")
    st.order!.autodsStatus = null
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: true, autodsOrderId: "ADS-4" })
    expect(st.posts).toBe(2)
  })

  it("a network error / 5xx is UNCERTAIN, not FAILED (A's probe P2)", async () => {
    Object.assign(process.env, OPEN)
    st.answer = "throw"
    await submitPaidOrderToAutoDS("o1")
    expect(st.order!.autodsStatus).toBe("UNCERTAIN")
    st.order = paidOrder()
    st.answer = { status: 503, body: {} }
    orders.set("o2", { status: "paid", paymentSettlementStatus: "PAID" })
    st.order.id = "o2"
    await submitPaidOrderToAutoDS("o2")
    expect(st.order.autodsStatus).toBe("UNCERTAIN")
  })

  it("refund lands DURING the AutoDS call (A's probe P3): supplier facts kept, no ORDERED / fulfilledAt on the refunded order", async () => {
    Object.assign(process.env, OPEN)
    st.onPost = () => {
      st.order!.status = "refunded"
      st.order!.paymentSettlementStatus = "REFUNDED"
    }
    const r = await submitPaidOrderToAutoDS("o1")
    expect(r).toMatchObject({ ok: true, autodsOrderId: "ADS-1" }) // AutoDS did place it: the fact is kept for the recall
    expect(st.order!.autodsOrderId).toBe("ADS-1")
    expect((st.order as unknown as { fulfillmentStatus?: string }).fulfillmentStatus).toBeUndefined()
    expect((st.order as unknown as { fulfilledAt?: Date }).fulfilledAt).toBeUndefined()
  })

  it("no refund: the fulfilment facts are written as before", async () => {
    Object.assign(process.env, OPEN)
    await submitPaidOrderToAutoDS("o1")
    expect((st.order as unknown as { fulfillmentStatus?: string }).fulfillmentStatus).toBe("ORDERED")
  })
})

