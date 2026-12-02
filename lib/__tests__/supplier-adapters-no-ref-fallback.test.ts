import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/** W3 — a purchase key that is not `order:` / `blind:` / `china:` escapes the order money fence. No adapter may invent one. */
function* files(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    if (/node_modules|__tests__/.test(p)) continue
    if (statSync(p).isDirectory()) yield* files(p)
    else if (/\.ts$/.test(n)) yield p
  }
}

describe("W3 — no `ref:` fallback purchase key", () => {
  it("no source file builds a `ref:` purchase key any more", () => {
    const offenders = [...files("lib"), ...files("app")].filter((f) => /`ref:\$\{/.test(readFileSync(f, "utf8")))
    expect(offenders).toEqual([])
  })
  it("CJ, partner REST and AliExpress adapters refuse an empty key list before any call", () => {
    const cj = readFileSync("lib/suppliers/adapters/cj-dropshipping.adapter.ts", "utf8")
    expect(cj.indexOf('errorMessage: "supplier_purchase_missing_key"')).toBeLessThan(cj.indexOf("guardSupplierPurchase<"))
    const rest = readFileSync("lib/suppliers/rest-adapter.ts", "utf8")
    expect(rest.indexOf('throw new Error("supplier_purchase_missing_key")')).toBeLessThan(rest.indexOf("guardSupplierPurchase<"))
    const ae = readFileSync("lib/aliexpress-ds-create-order.ts", "utf8")
    expect(ae).toContain('return { ok: false, error: "supplier_purchase_missing_key", methodAttempts: [] }')
  })
  it("the batch engine always passes one `order:` key per line", () => {
    expect(readFileSync("lib/suppliers/place-order-bridge.ts", "utf8")).toContain("purchaseKeys: [...new Set(input.group.lines.map((l) => `order:${l.orderId}`))]")
  })
})
