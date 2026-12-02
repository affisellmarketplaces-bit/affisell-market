import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Blind dropship pays the supplier (Stripe Connect transfer) BEFORE placing its order. That payment now passes the
 * central supplier-purchase lock (`supplier_payment` AND `partner_rest`) and carries an idempotency key per
 * (order, supplier): with the lock closed — the default — nothing leaves; a retry / concurrent run sends it once.
 */
const h = vi.hoisted(() => ({
  transfers: [] as Array<{ params: { amount: number; destination: string }; opts: { idempotencyKey?: string } | undefined }>,
  updates: [] as Array<{ status?: string; lastFulfillError?: string | null }>,
  createOrder: vi.fn(async () => ({ supplier_order_id: "so_1" })),
  status: "paid",
}))

vi.mock("@/lib/stripe", () => ({
  getStripeClient: () => ({
    transfers: {
      create: vi.fn(async (params: { amount: number; destination: string }, opts?: { idempotencyKey?: string }) => {
        h.transfers.push({ params, opts })
        return { id: `tr_${h.transfers.length}` }
      }),
    },
  }),
}))
vi.mock("@/lib/blind-dropship-slack", () => ({ blindDropshipSlackAlert: vi.fn(async () => {}) }))
vi.mock("@/lib/blind-dropship-crypto", () => ({ openBlindSecret: () => "key" }))
vi.mock("@/lib/suppliers/build-rest-adapter", () => ({ buildSupplierAdapterFromConfig: () => ({ createOrder: h.createOrder }) }))
vi.mock("@/lib/prisma", () => {
  const order = {
    findUnique: vi.fn(async () => ({
      id: "bo_1",
      status: h.status,
      shippingAddress: { name: "A", line1: "1 rue", city: "Aix", postal_code: "13100", country: "FR" },
      items: [
        {
          id: "it_1",
          blindDropshipSupplierId: "sup_A",
          supplierPriceAtOrderCents: 1200,
          quantity: 2,
          supplierSkuAtOrder: "SKU",
          blindDropshipSupplier: { config: { stripeConnectAccountId: "acct_A" }, apiEndpoint: "https://x", apiKeyEncrypted: "e" },
        },
      ],
    })),
    update: vi.fn(async ({ data }: { data: { status?: string; lastFulfillError?: string | null } }) => {
      h.updates.push(data)
      if (data.status) h.status = data.status
      return {}
    }),
  }
  return {
    prisma: {
      blindDropshipOrder: order,
      blindDropshipOrderItem: { update: vi.fn(() => ({})) },
      $transaction: vi.fn(async () => []),
    },
  }
})

import { blindSupplierPaymentIdempotencyKey, runBlindDropshipFulfillment } from "@/lib/blind-dropship-fulfill"

const OPEN = {
  BLIND_DROPSHIP_ENABLE_STRIPE_TRANSFERS: "true",
  SUPPLIER_PURCHASES_ENABLED: "true",
  SUPPLIER_PURCHASE_CHANNELS: "partner_rest,supplier_payment",
  SUPPLIER_PURCHASE_DAILY_LIMITS: "partner_rest=unlimited,supplier_payment=unlimited",
}

beforeEach(() => {
  h.transfers = []
  h.updates = []
  h.status = "paid"
  h.createOrder.mockClear()
  vi.spyOn(console, "error").mockImplementation(() => {})
})
afterEach(() => vi.unstubAllEnvs())

const stub = (env: Record<string, string>) => {
  for (const k of ["BLIND_DROPSHIP_ENABLE_STRIPE_TRANSFERS", "SUPPLIER_PURCHASES_ENABLED", "SUPPLIER_PURCHASE_CHANNELS", "SUPPLIER_PURCHASE_DAILY_LIMITS"])
    vi.stubEnv(k, env[k] ?? "")
}

describe("blind dropship supplier payment", () => {
  it("transfers switch ON but the purchase lock CLOSED (production default) → no money leaves, manual payment", async () => {
    stub({ BLIND_DROPSHIP_ENABLE_STRIPE_TRANSFERS: "true" })
    await expect(runBlindDropshipFulfillment("bo_1")).rejects.toThrow(/verrou achats/)
    expect(h.transfers).toHaveLength(0)
    expect(h.createOrder).not.toHaveBeenCalled()
    expect(h.updates.at(-1)).toMatchObject({ status: "awaiting_manual_payment" })
    expect(h.updates.at(-1)?.lastFulfillError).toMatch(/supplier_payment: master_switch_absent/)
  })

  it("only partner_rest open (supplier_payment closed) → still nothing paid", async () => {
    stub({ ...OPEN, SUPPLIER_PURCHASE_CHANNELS: "partner_rest", SUPPLIER_PURCHASE_DAILY_LIMITS: "partner_rest=unlimited" })
    await expect(runBlindDropshipFulfillment("bo_1")).rejects.toThrow(/verrou achats/)
    expect(h.transfers).toHaveLength(0)
  })

  it("both open → ONE transfer per supplier with an idempotency key per (order, supplier)", async () => {
    stub(OPEN)
    await runBlindDropshipFulfillment("bo_1").catch(() => {}) // order placement itself is #35's guard (not under test here)
    expect(h.transfers).toHaveLength(1)
    expect(h.transfers[0]!.params).toMatchObject({ amount: 2400, destination: "acct_A" })
    expect(h.transfers[0]!.opts?.idempotencyKey).toBe(blindSupplierPaymentIdempotencyKey("bo_1", "sup_A"))
  })

  it("a re-run of the same order (crash before the status update, concurrent event) reuses the SAME key → Stripe pays once", async () => {
    stub(OPEN)
    await runBlindDropshipFulfillment("bo_1").catch(() => {})
    h.status = "paid" // the crash left the order 'paid'
    await runBlindDropshipFulfillment("bo_1").catch(() => {})
    expect(h.transfers).toHaveLength(2)
    expect(new Set(h.transfers.map((t) => t.opts?.idempotencyKey)).size).toBe(1)
  })

  it("transfers switch OFF → unchanged (manual payment, nothing sent)", async () => {
    stub({ ...OPEN, BLIND_DROPSHIP_ENABLE_STRIPE_TRANSFERS: "" })
    await expect(runBlindDropshipFulfillment("bo_1")).rejects.toThrow(/Fournisseur non payé/)
    expect(h.transfers).toHaveLength(0)
  })
})
