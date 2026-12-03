import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { REDACTED, redactSupplierPayload } from "@/lib/suppliers/redact-supplier-payload"

describe("W2 — supplier request / response copies keep no buyer personal data", () => {
  it("a CJ-shaped order request: name, phone, e-mail, address, zip, city redacted; country, SKU, quantity, refs kept", () => {
    const req = {
      orderNumber: "afb-b1-s1",
      shippingCountryCode: "FR",
      shippingCustomerName: "Jeanne Martin",
      shippingPhone: "+33612345678",
      shippingAddress: "12 rue des Lilas",
      shippingAddress2: "Bât B",
      shippingZip: "13100",
      shippingCity: "Aix-en-Provence",
      shippingProvince: "PACA",
      email: "jeanne@example.com",
      remark: "Laisser chez la voisine jeanne@example.com",
      products: [{ vid: "V123", quantity: 2 }],
      shipping: { firstName: "Jeanne", lastName: "Martin", addressLine1: "12 rue", postalCode: "13100", country: "FR" },
    }
    const out = redactSupplierPayload(req) as Record<string, unknown>
    expect(out.orderNumber).toBe("afb-b1-s1")
    expect(out.shippingCountryCode).toBe("FR")
    expect(out.products).toEqual([{ vid: "V123", quantity: 2 }])
    for (const k of ["shippingCustomerName", "shippingPhone", "shippingAddress", "shippingAddress2", "shippingZip", "shippingCity", "shippingProvince", "email", "remark"])
      expect(out[k], k).toBe(REDACTED)
    expect(out.shipping).toEqual({ firstName: REDACTED, lastName: REDACTED, addressLine1: REDACTED, postalCode: REDACTED, country: "FR" })
    const text = JSON.stringify(out)
    for (const leak of ["Jeanne", "Martin", "612345678", "Lilas", "13100", "Aix", "@"]) expect(text, leak).not.toContain(leak)
  })
  it("empty values stay empty (shows what was NOT sent), non-objects pass through, an e-mail under any key is caught", () => {
    expect(redactSupplierPayload({ phone: "", city: null })).toEqual({ phone: "", city: null })
    expect(redactSupplierPayload(42)).toBe(42)
    expect(redactSupplierPayload({ x: { y: "a@b.co" } })).toEqual({ x: { y: REDACTED } })
  })
  it("both write points redact (batch engine + supplier webhook)", () => {
    expect(readFileSync("lib/auto-order/apply-place-result.ts", "utf8")).toContain("rawRequest: redactSupplierPayload(placed.rawRequest)")
    expect(readFileSync("app/api/webhooks/supplier-order/route.ts", "utf8")).toContain("rawResponse: redactSupplierPayload(json)")
  })
})
