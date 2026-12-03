import { describe, expect, it } from "vitest"

import { guardSupplierPurchase } from "@/lib/supplier-purchase/guard.server"
import {
  closeManualSupplierPurchase,
  confirmManualSupplierPurchase,
  reserveManualSupplierPurchase,
} from "@/lib/supplier-purchase/manual-reservation"
import { memoryClaimStore } from "@/lib/supplier-purchase/memory-claim-store"

const ENV = {
  SUPPLIER_PURCHASES_ENABLED: "true",
  SUPPLIER_PURCHASE_CHANNELS: "autods",
  SUPPLIER_PURCHASE_DAILY_LIMITS: "autods=100",
}

describe("manual purchase reservation — protection BEFORE the supplier call", () => {
  it("a person cannot buy what the engine already bought", async () => {
    const store = memoryClaimStore()
    let calls = 0
    const r = await guardSupplierPurchase(
      { channel: "autods", path: "autods.submit", keys: ["order:o1"], env: ENV, store },
      async () => (calls++, { kind: "placed", supplierOrderId: "ADS-1", value: null })
    )
    expect(r.kind).toBe("sent")
    const m = await reserveManualSupplierPurchase({ orderId: "o1", channel: "autods", store })
    expect(m).toEqual({ kind: "already_placed", supplierOrderId: "ADS-1" })
    expect(calls).toBe(1)
  })

  it("the engine cannot buy what a person reserved / bought", async () => {
    const store = memoryClaimStore()
    const m = await reserveManualSupplierPurchase({ orderId: "o2", channel: "autods", store })
    expect(m.kind).toBe("reserved")
    let calls = 0
    const send = async () => (calls++, { kind: "placed" as const, supplierOrderId: "X", value: null })
    const during = await guardSupplierPurchase({ channel: "autods", path: "autods.submit", keys: ["order:o2"], env: ENV, store }, send)
    expect(during.kind).toBe("in_flight_or_uncertain")
    if (m.kind !== "reserved") throw new Error()
    await confirmManualSupplierPurchase(m.held, "MAN-7", store)
    const after = await guardSupplierPurchase({ channel: "autods", path: "autods.submit", keys: ["order:o2"], env: ENV, store }, send)
    expect(after).toEqual({ kind: "already_placed", supplierOrderId: "MAN-7" })
    expect(calls).toBe(0)
  })

  it("two people: only one gets the reservation", async () => {
    const store = memoryClaimStore()
    const [a, b] = await Promise.all([
      reserveManualSupplierPurchase({ orderId: "o3", channel: "autods", store }),
      reserveManualSupplierPurchase({ orderId: "o3", channel: "autods", store }),
    ])
    expect([a.kind, b.kind].sort()).toEqual(["refused", "reserved"])
  })

  it("not bought → re-claimable; unsure → uncertain, nobody may buy", async () => {
    const store = memoryClaimStore()
    const a = await reserveManualSupplierPurchase({ orderId: "o4", channel: "autods", store })
    if (a.kind !== "reserved") throw new Error()
    await closeManualSupplierPurchase(a.held, "not_bought", store)
    const b = await reserveManualSupplierPurchase({ orderId: "o4", channel: "autods", store })
    if (b.kind !== "reserved") throw new Error()
    await closeManualSupplierPurchase(b.held, "unsure", store)
    expect(await reserveManualSupplierPurchase({ orderId: "o4", channel: "autods", store })).toEqual({
      kind: "refused",
      status: "uncertain",
    })
  })

  it("a refunded / closed order cannot be reserved (order money fence)", async () => {
    const store = memoryClaimStore({}, new Map([["o5", { status: "refunded", settlement: "REFUNDED" } as never]]))
    const r = await reserveManualSupplierPurchase({ orderId: "o5", channel: "autods", store })
    expect(r.kind).toBe("order_not_purchasable")
  })

  it("confirm without a supplier order id is refused; bad order id never claims", async () => {
    const store = memoryClaimStore()
    const a = await reserveManualSupplierPurchase({ orderId: "o6", channel: "autods", store })
    if (a.kind !== "reserved") throw new Error()
    await expect(confirmManualSupplierPurchase(a.held, "  ", store)).rejects.toThrow("supplier_order_id_required")
    expect((await reserveManualSupplierPurchase({ orderId: " ", channel: "autods", store })).kind).toBe("store_unavailable")
    expect(store.rows.size).toBe(1)
  })
})
