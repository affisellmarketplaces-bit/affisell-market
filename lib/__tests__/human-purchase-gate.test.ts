import { describe, expect, it } from "vitest"

import { guardSupplierPurchase } from "@/lib/supplier-purchase/guard.server"
import { gateHumanFulfilment, humanGateMode, humanReference } from "@/lib/supplier-purchase/human-purchase-gate"
import { memoryClaimStore } from "@/lib/supplier-purchase/memory-claim-store"

const ENV = { SUPPLIER_PURCHASES_ENABLED: "true", SUPPLIER_PURCHASE_CHANNELS: "cj", SUPPLIER_PURCHASE_DAILY_LIMITS: "cj=100" }
const engineBuys = (store: ReturnType<typeof memoryClaimStore>, id: string) =>
  guardSupplierPurchase({ channel: "cj", path: "engine", keys: [`order:${id}`], env: ENV, store }, async () => ({
    kind: "placed" as const,
    supplierOrderId: `CJ-${id}`,
    value: null,
  }))
const gate = (store: ReturnType<typeof memoryClaimStore>, o: Partial<Parameters<typeof gateHumanFulfilment>[0]>) => {
  const logs: Record<string, unknown>[] = []
  const p = gateHumanFulfilment({ orderIds: ["o1"], actorId: "sup1", action: "start", route: "t", mode: "enforce", store: async () => store, log: (l) => logs.push(l), ...o })
  return p.then((r) => ({ r, logs }))
}

describe("human purchase gate — a person never buys around the reservation", () => {
  it("mode: default off, only exact warn / enforce switch it on", () => {
    expect(humanGateMode({})).toBe("off")
    expect(humanGateMode({ MANUAL_PURCHASE_RESERVATION: "ENFORCE" })).toBe("off")
    expect(humanGateMode({ MANUAL_PURCHASE_RESERVATION: "warn" })).toBe("warn")
    expect(humanGateMode({ MANUAL_PURCHASE_RESERVATION: "enforce" })).toBe("enforce")
  })

  it("off: reads and writes nothing (store never opened)", async () => {
    let opened = false
    const r = await gateHumanFulfilment({ orderIds: ["o1"], actorId: "s", action: "start", route: "t", mode: "off", store: async () => ((opened = true), memoryClaimStore()) })
    expect(r.allowed).toBe(true)
    expect(opened).toBe(false)
  })

  it("enforce: a person starting an order the engine bought is refused; the engine cannot buy after a person started", async () => {
    const store = memoryClaimStore()
    await engineBuys(store, "o1")
    expect((await gate(store, {})).r).toEqual({ allowed: false, code: "already_purchased", detail: "CJ-o1" })

    const s2 = memoryClaimStore()
    expect((await gate(s2, { orderIds: ["o2"] })).r.allowed).toBe(true)
    expect(s2.rows.get("order:o2")).toMatchObject({ status: "placed", supplierOrderId: humanReference("sup1") })
    let calls = 0
    const after = await guardSupplierPurchase({ channel: "cj", path: "engine", keys: ["order:o2"], env: ENV, store: s2 }, async () => (calls++, { kind: "placed" as const, supplierOrderId: "X", value: null }))
    expect(after.kind).toBe("already_placed")
    expect(calls).toBe(0)
  })

  it("the same person: preparing then shipped is allowed (idempotent); another person is refused", async () => {
    const store = memoryClaimStore()
    expect((await gate(store, {})).r.allowed).toBe(true)
    expect((await gate(store, { action: "ship" })).r.allowed).toBe(true)
    expect((await gate(store, { actorId: "other" })).r).toMatchObject({ allowed: false, code: "already_purchased" })
  })

  it("ship after an engine purchase is allowed but logged (tracking is not a purchase)", async () => {
    const store = memoryClaimStore()
    await engineBuys(store, "o1")
    const { r, logs } = await gate(store, { action: "ship" })
    expect(r.allowed).toBe(true)
    expect(logs).toContainEqual(expect.objectContaining({ result: "tracking_after_engine_purchase", orderId: "o1" }))
  })

  it("in progress / uncertain → refused; a refunded order cannot be started", async () => {
    const store = memoryClaimStore()
    await store.tryClaimAll(["order:o1"], "cj", "engine", "tok")
    expect((await gate(store, {})).r).toMatchObject({ allowed: false, code: "purchase_in_progress" })
    const refunded = memoryClaimStore({}, new Map([["o9", { status: "refunded", settlement: "REFUNDED" } as never]]))
    expect((await gate(refunded, { orderIds: ["o9"] })).r).toMatchObject({ allowed: false, code: "order_not_purchasable" })
  })

  it("warn: never writes, logs what enforce would refuse, always allows", async () => {
    const store = memoryClaimStore()
    await engineBuys(store, "o1")
    const { r, logs } = await gate(store, { mode: "warn", orderIds: ["o1", "o2"] })
    expect(r.allowed).toBe(true)
    expect(logs).toContainEqual(expect.objectContaining({ result: "would_refuse_if_enforced", orderId: "o1" }))
    expect(store.rows.has("order:o2")).toBe(false)
  })

  it("store down: enforce refuses (fail closed), warn allows", async () => {
    const down = async () => {
      throw new Error("db down")
    }
    expect((await gateHumanFulfilment({ orderIds: ["o1"], actorId: "s", action: "start", route: "t", mode: "enforce", store: down, log: () => {} })).allowed).toBe(false)
    expect((await gateHumanFulfilment({ orderIds: ["o1"], actorId: "s", action: "start", route: "t", mode: "warn", store: down, log: () => {} })).allowed).toBe(true)
  })
})
