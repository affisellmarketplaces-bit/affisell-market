import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

const calls = vi.hoisted(() => ({
  placed: 0,
  applied: [] as Array<{ placed: { status: string; errorMessage?: string | null } }>,
  settled: [] as Array<{ status: string; errorMessage?: string | null }>,
  finalized: 0,
}))

vi.mock("@/lib/suppliers/place-order-bridge", () => ({
  placeOrderViaSupplierAdapter: vi.fn(async () => {
    calls.placed += 1
    return { supplierOrderId: "SUP-1", status: "PLACED" }
  }),
}))
vi.mock("@/lib/suppliers/place-order-idempotency", () => ({ loadIdempotentPlaceOrderResult: vi.fn(async () => null) }))
vi.mock("@/lib/auto-order/apply-place-result", () => ({
  applySupplierPlaceOrderResult: vi.fn(async (a: (typeof calls.applied)[number]) => {
    calls.applied.push(a)
  }),
}))
vi.mock("@/lib/auto-order/batch-finalize", () => ({
  finalizeAutoFulfillmentBatch: vi.fn(async () => {
    calls.finalized += 1
  }),
}))
vi.mock("@/lib/supplier-purchase/guard.server", () => ({
  settleHeldAfterPlacement: vi.fn(async (_held: unknown, placed: (typeof calls.settled)[number]) => {
    calls.settled.push(placed)
  }),
}))

import { processPlaceSupplierOrderJob } from "@/lib/auto-order/bullmq/place-order.processor"

const OPEN = {
  SUPPLIER_PURCHASES_ENABLED: "true",
  SUPPLIER_PURCHASE_CHANNELS: "cj,partner_rest,supplier_payment",
  SUPPLIER_PURCHASE_DAILY_LIMITS: "cj=5,partner_rest=5,supplier_payment=5",
}

function job(channel: string) {
  return {
    supplierFulfillmentOrderId: "sfo_1",
    batchId: "b_1",
    paymentReference: "tr_paid",
    purchaseClaimToken: "tok_1",
    reference: "ref",
    contactEmail: "ops@example.test",
    shipping: {} as never,
    group: {
      providerId: "prov_1",
      channel,
      paymentMethod: "STRIPE_CONNECT",
      totalCostCents: 1000,
      lines: [{ orderId: "ord_1", productId: "p_1", quantity: 1, unitCostCents: 1000 }],
    } as never,
  }
}

describe("BullMQ place-order worker re-checks the supplier channel when the job RUNS", () => {
  const saved = { ...process.env }
  beforeEach(() => {
    calls.placed = 0
    calls.applied = []
    calls.settled = []
    calls.finalized = 0
    for (const k of Object.keys(OPEN)) delete process.env[k]
    delete process.env.DISABLE_AUTO_BUY
    delete process.env.AUTO_ORDER_ENABLED
  })
  afterAll(() => {
    process.env = saved
  })

  it("channel open → the supplier order is placed (unchanged)", async () => {
    Object.assign(process.env, OPEN)
    await processPlaceSupplierOrderJob(job("CJ_DROPSHIPPING"))
    expect(calls.placed).toBe(1)
  })

  it("kill switch flipped after queueing → nothing is placed, the job FAILS without retry, the claim is settled", async () => {
    Object.assign(process.env, OPEN, { DISABLE_AUTO_BUY: "true" })
    await expect(processPlaceSupplierOrderJob(job("CJ_DROPSHIPPING"))).resolves.toBeUndefined()
    expect(calls.placed).toBe(0)
    expect(calls.applied[0]?.placed).toMatchObject({
      status: "FAILED",
      errorMessage: "supplier_purchase_blocked:kill_switch_disable_auto_buy",
    })
    expect(calls.settled[0]).toMatchObject({ status: "FAILED" })
    expect(calls.finalized).toBe(1)
  })

  it("partner REST channel removed from the list → refused at execution", async () => {
    Object.assign(process.env, OPEN, { SUPPLIER_PURCHASE_CHANNELS: "cj,supplier_payment" })
    await processPlaceSupplierOrderJob(job("BLIND_REST"))
    expect(calls.placed).toBe(0)
    expect(calls.applied[0]?.placed.errorMessage).toBe("supplier_purchase_blocked:channel_not_enabled")
  })

  it("everything absent (fail-closed default) → refused", async () => {
    await processPlaceSupplierOrderJob(job("CJ_DROPSHIPPING"))
    expect(calls.placed).toBe(0)
    expect(calls.applied[0]?.placed.errorMessage).toMatch(/^supplier_purchase_blocked:master_switch_absent/)
  })

  it("a channel with no purchase policy (manual / email providers) is not re-checked here", async () => {
    await processPlaceSupplierOrderJob(job("EMAIL"))
    expect(calls.placed).toBe(1)
  })
})
