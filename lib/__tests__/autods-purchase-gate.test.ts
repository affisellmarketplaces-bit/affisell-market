import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Session B review of #35: AutoDS auto-order (`/auto-order/order/create-external` — AutoDS BUYS from the source
 * marketplace with the account's payment method) was outside the central supplier-purchase lock. It ran whenever
 * AUTODS_API_KEY was set, re-POSTed after a timeout / 5xx on the next trigger (possible duplicate purchase), and
 * checked `status = 'paid'` only. It now goes through the guard (channel `autods`, closed by default).
 */
type OrderRow = {
  id: string
  createdAt: Date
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
  alerts: [] as string[],
}))

vi.mock("@/lib/ops-webhook", () => ({
  opsWebhookAlert: vi.fn(async (text: string) => {
    st.alerts.push(text)
    return { slack: false, discord: false }
  }),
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
  // Pre-call protection: orders created after the end of the feed / manual era may be sent (see pre-call-check.ts).
  AUTODS_LEGACY_FEED_RETIRED_AT: "2026-12-01T00:00:00Z",
}
const saved = { ...process.env }
let orders: Map<string, { status: string; paymentSettlementStatus: string }>
let claims: ReturnType<typeof memoryClaimStore>

function paidOrder(): OrderRow {
  return {
    id: "o1",
    createdAt: new Date("2026-12-05T10:00:00Z"),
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
  st.alerts = []
  orders = new Map([["o1", { status: "paid", paymentSettlementStatus: "PAID" }]])
  claims = memoryClaimStore({}, orders)
  setSupplierPurchaseClaimStoreForTests(claims)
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

/** A signed AutoDS webhook attaching the real id WHILE our create call is in flight (what attach-orphan-event does). */
function webhookAttachesDuringSend(autodsId: string) {
  st.onPost = () => {
    st.order!.autodsOrderId = autodsId
    st.order!.autodsStatus = "PROCESSING"
    const row = claims.rows.get("order:o1")!
    claims.rows.set("order:o1", { ...row, status: "placed", supplierOrderId: autodsId })
  }
}

describe("A's second review of #76 — R1, R4 and the races around a webhook during the send", () => {
  it("webhook during the send, then the SAME id in the 2xx → placed, nothing overwritten", async () => {
    Object.assign(process.env, OPEN)
    webhookAttachesDuringSend("ADS-1")
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: true, autodsOrderId: "ADS-1" })
    expect(st.order!.autodsOrderId).toBe("ADS-1")
    expect(claims.rows.get("order:o1")).toMatchObject({ status: "placed", supplierOrderId: "ADS-1" })
  })

  it("R1: webhook attached during the send, then an UNCERTAIN answer → PROCESSING and the id are kept (was: back to UNCERTAIN)", async () => {
    Object.assign(process.env, OPEN)
    webhookAttachesDuringSend("ADS-W")
    st.answers = [{ status: 504, body: {} }]
    await submitPaidOrderToAutoDS("o1")
    expect(st.order).toMatchObject({ autodsOrderId: "ADS-W", autodsStatus: "PROCESSING" })
    expect(claims.rows.get("order:o1")!.status).toBe("placed") // the proof stays
  })

  it("R1: same for a refusal answer — an attached order is never marked FAILED", async () => {
    Object.assign(process.env, OPEN)
    webhookAttachesDuringSend("ADS-W")
    st.answers = [{ status: 400, body: {} }]
    await submitPaidOrderToAutoDS("o1")
    expect(st.order).toMatchObject({ autodsOrderId: "ADS-W", autodsStatus: "PROCESSING" })
  })

  it("R4: a real AutoDS id is never replaced — webhook attached ADS-W, the 2xx says ADS-Y → kept, uncertain, ops alerted", async () => {
    Object.assign(process.env, OPEN)
    webhookAttachesDuringSend("ADS-W")
    st.answers = [{ status: 201, body: { id: "ADS-Y" } }]
    const r = await submitPaidOrderToAutoDS("o1")
    expect(r).toMatchObject({ ok: false, error: "uncertain:autods_id_conflict:ADS-Y" })
    expect(st.order!.autodsOrderId).toBe("ADS-W")
    expect(st.alerts.some((a) => a.includes("ADS-Y") && a.includes("ADS-W"))).toBe(true)
  })

  it("R4: 2xx WITHOUT an id → our id is NOT stored as the AutoDS id; PENDING; claim uncertain (placed_without_id), never re-sent", async () => {
    Object.assign(process.env, OPEN)
    st.answers = [{ status: 201, body: { status: "PENDING" } }]
    const r = await submitPaidOrderToAutoDS("o1")
    expect(r).toMatchObject({ ok: false, error: "uncertain:placed_without_id", retryable: false })
    expect(st.order).toMatchObject({ autodsOrderId: null, autodsStatus: "PENDING" })
    expect(claims.rows.get("order:o1")).toMatchObject({ status: "uncertain", error: "placed_without_id" })
    await submitPaidOrderToAutoDS("o1")
    expect(st.posts).toBe(1)
  })

  it("R4: …and the order IS created, so its fulfilment facts are written (unless closed)", async () => {
    Object.assign(process.env, OPEN)
    st.answers = [{ status: 201, body: {} }]
    await submitPaidOrderToAutoDS("o1")
    expect((st.order as unknown as { fulfillmentStatus?: string }).fulfillmentStatus).toBe("ORDERED")
  })

  it("daily quota: autods=1 → the second order is refused before any call (no bypass)", async () => {
    Object.assign(process.env, OPEN, { SUPPLIER_PURCHASE_DAILY_LIMITS: "autods=1" })
    expect((await submitPaidOrderToAutoDS("o1")).ok).toBe(true)
    st.order = { ...paidOrder(), id: "o2" }
    orders.set("o2", { status: "paid", paymentSettlementStatus: "PAID" })
    expect(await submitPaidOrderToAutoDS("o2")).toMatchObject({ ok: false, error: "supplier_purchase_blocked:daily_limit_reached" })
    expect(st.posts).toBe(1)
  })
})


describe("PRE-CALL protection — an order that may already exist at AutoDS is never re-sent (residual doubles of the simulation)", () => {
  it("cutoff NOT configured → no order is sent (fail closed), order goes to MANUAL_REQUIRED, claim re-claimable", async () => {
    Object.assign(process.env, OPEN)
    delete process.env.AUTODS_LEGACY_FEED_RETIRED_AT
    const r = await submitPaidOrderToAutoDS("o1")
    expect(r).toMatchObject({ ok: false, error: "autods_legacy_cutoff_unset" })
    expect(st.posts).toBe(0)
  })
  it("order created BEFORE the end of the feed / manual era → never sent automatically (may exist at AutoDS)", async () => {
    Object.assign(process.env, OPEN, { AUTODS_LEGACY_FEED_RETIRED_AT: "2026-12-10T00:00:00Z" })
    expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: false, error: "autods_legacy_era_order_needs_check" })
    expect(st.posts).toBe(0)
  })
  it("lookup adapter says FOUND → no POST, the existing AutoDS order is attached (placed)", async () => {
    Object.assign(process.env, OPEN, { AUTODS_LEGACY_FEED_RETIRED_AT: "2026-12-10T00:00:00Z" })
    const { setAutoDsLookupAdapter } = await import("@/lib/autods/pre-call-check")
    setAutoDsLookupAdapter(async () => ({ kind: "found", autodsOrderId: "ADS-OLD" }))
    try {
      expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: true, autodsOrderId: "ADS-OLD", alreadyExists: true })
      expect(st.posts).toBe(0)
    } finally {
      setAutoDsLookupAdapter(null)
    }
  })
  it("lookup ERROR → no POST (an unanswered search is never an absence)", async () => {
    Object.assign(process.env, OPEN)
    const { setAutoDsLookupAdapter } = await import("@/lib/autods/pre-call-check")
    setAutoDsLookupAdapter(async () => {
      throw new Error("autods 503")
    })
    try {
      expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: false })
      expect(st.posts).toBe(0)
    } finally {
      setAutoDsLookupAdapter(null)
    }
  })
  it("lookup ABSENT → sent once, even for a legacy-era order (the adapter proved it does not exist)", async () => {
    Object.assign(process.env, OPEN, { AUTODS_LEGACY_FEED_RETIRED_AT: "2026-12-10T00:00:00Z" })
    const { setAutoDsLookupAdapter } = await import("@/lib/autods/pre-call-check")
    setAutoDsLookupAdapter(async () => ({ kind: "absent" }))
    try {
      expect(await submitPaidOrderToAutoDS("o1")).toMatchObject({ ok: true, autodsOrderId: "ADS-1" })
      expect(st.posts).toBe(1)
    } finally {
      setAutoDsLookupAdapter(null)
    }
  })
})
