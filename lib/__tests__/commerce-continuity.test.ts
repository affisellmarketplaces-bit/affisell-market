import fs from "node:fs"
import path from "node:path"

import { afterEach, describe, expect, it, vi } from "vitest"

import { checkoutRefusalKind, refusalIsRetryable } from "@/lib/commerce/checkout-error"
import {
  clearListingPurchasabilityMemo,
  purchasabilityFromAdvisory,
  purchasableStock,
  readListingPurchasability,
} from "@/lib/commerce/listing-purchasability"

afterEach(() => clearListingPurchasabilityMemo())

describe("listing purchasability — said on the product page, not discovered at payment", () => {
  it("reads the advisory answer; anything unusable is 'unknown' (display as before, the payment gate decides)", () => {
    expect(purchasabilityFromAdvisory("l1", { unavailableProductIds: ["l1"] })).toBe("temporarily_unavailable")
    expect(purchasabilityFromAdvisory("l1", { unavailableProductIds: ["l2"] })).toBe("payable")
    expect(purchasabilityFromAdvisory("l1", null)).toBe("unknown")
    expect(purchasabilityFromAdvisory("l1", { unavailableProductIds: "l1" })).toBe("unknown")
  })

  it("only an unpayable listing zeroes the stock the buy buttons see", () => {
    expect(purchasableStock(7, "temporarily_unavailable")).toBe(0)
    expect(purchasableStock(7, "unknown")).toBe(7)
    expect(purchasableStock(7, "payable")).toBe(7)
  })

  it("endpoint missing (before #35), failing or throwing → unknown, never a false 'unavailable'", async () => {
    expect(await readListingPurchasability("l1", vi.fn(async () => new Response("", { status: 404 })) as never)).toBe("unknown")
    expect(await readListingPurchasability("l1", vi.fn(async () => { throw new Error("offline") }) as never)).toBe("unknown")
    expect(await readListingPurchasability("l1", vi.fn(async () => new Response("<html>", { status: 200 })) as never)).toBe("unknown")
  })

  it("asks once per listing per minute", async () => {
    const f = vi.fn(async () => Response.json({ unavailableProductIds: ["l1"] }))
    expect(await readListingPurchasability("l1", f as never, 1000)).toBe("temporarily_unavailable")
    expect(await readListingPurchasability("l1", f as never, 30_000)).toBe("temporarily_unavailable")
    expect(f).toHaveBeenCalledTimes(1)
    expect(String((f.mock.calls[0] as unknown[])[0])).toBe("/api/checkout/deliverability?ids=l1")
  })
})

describe("checkout refusal — never a raw code, never 'try again' when retrying cannot work", () => {
  it("maps the #35 refusal and the existing codes", () => {
    expect(checkoutRefusalKind(409, { error: "PRODUCT_TEMPORARILY_UNAVAILABLE", code: "checkout_deliverability_refused" })).toBe("temporarily_unavailable")
    expect(checkoutRefusalKind(409, { error: "out_of_stock" })).toBe("out_of_stock")
    expect(checkoutRefusalKind(400, { error: "delivery_destination_unavailable" })).toBe("destination_unavailable")
    expect(checkoutRefusalKind(502, null)).toBe("payment_unavailable")
    expect(checkoutRefusalKind(400, { error: "something_new" })).toBe("generic")
    expect(refusalIsRetryable("temporarily_unavailable")).toBe(false)
    expect(refusalIsRetryable("payment_unavailable")).toBe(true)
  })

  it("the product page reads purchasability and labels it 'temporarily unavailable' (8 languages), not 'out of stock'", () => {
    const c = fs.readFileSync(path.join(process.cwd(), "app/marketplace/[id]/use-listing-detail-controller.ts"), "utf8")
    expect(c).toMatch(/readListingPurchasability\(listingId\)/)
    expect(c).toMatch(/purchasableStock\(raw, purchasability\)/)
    for (const l of ["fr", "en", "de", "es", "it", "nl", "pl", "zh"]) {
      const m = JSON.parse(fs.readFileSync(path.join(process.cwd(), `messages/${l}.json`), "utf8"))
      expect(m.Product.temporarilyUnavailable, l).toBeTruthy()
      expect(m.Product.temporarilyUnavailable, l).not.toBe(m.Product.outOfStock)
    }
  })
})

import { buyerOrderSituation, PREPARING_LONG_AFTER_DAYS } from "@/lib/commerce/buyer-order-situation"

describe("buyer order situation — a waiting paid order is explained, never a bare 'Paid'", () => {
  const now = new Date("2026-12-10T12:00:00Z")
  const base = { status: "paid", createdAt: "2026-12-09T12:00:00Z", trackingNumber: null, deliveredAt: null }

  it("a normal fresh order shows nothing extra", () => {
    expect(buyerOrderSituation(base, now)).toEqual({ kind: "none" })
  })

  it("paid without tracking for a while → explained from dates alone (works today, no backend change)", () => {
    expect(buyerOrderSituation({ ...base, createdAt: "2026-12-05T12:00:00Z" }, now)).toEqual({ kind: "preparing_long", days: 5 })
    expect(PREPARING_LONG_AFTER_DAYS).toBe(4)
  })

  it("with the proposed backend field: the exact situation, even on day 0", () => {
    expect(buyerOrderSituation({ ...base, attention: "supplier_check" }, now)).toEqual({ kind: "supplier_check", days: 1 })
    expect(buyerOrderSituation({ ...base, status: "refunded", attention: "refund_in_progress" }, now)).toEqual({ kind: "refund_in_progress" })
  })

  it("never on a shipped, delivered, refunded or cancelled order", () => {
    const old = { ...base, createdAt: "2026-11-01T00:00:00Z" }
    expect(buyerOrderSituation({ ...old, trackingNumber: "LP123" }, now).kind).toBe("none")
    expect(buyerOrderSituation({ ...old, deliveredAt: "2026-11-09T00:00:00Z" }, now).kind).toBe("none")
    expect(buyerOrderSituation({ ...old, status: "refunded" }, now).kind).toBe("none")
    expect(buyerOrderSituation({ ...old, status: "cancelled", attention: "supplier_check" }, now).kind).toBe("none")
  })

  it("every message exists in the 8 languages and keeps its {days} placeholder", () => {
    for (const l of ["fr", "en", "de", "es", "it", "nl", "pl", "zh"]) {
      const m = JSON.parse(fs.readFileSync(path.join(process.cwd(), `messages/${l}.json`), "utf8"))
      for (const k of ["PreparingLongTitle", "PreparingLongBody", "SupplierCheckTitle", "SupplierCheckBody", "RefundTitle", "RefundBody", "ContactSupport"]) {
        expect(m.buyerOrderDetail[`situation${k}`], `${l} ${k}`).toBeTruthy()
      }
      expect(m.buyerOrderDetail.situationPreparingLongBody, l).toContain("{days}")
      expect(m.checkoutErrors.temporarilyUnavailable, l).toBeTruthy()
    }
  })
})
