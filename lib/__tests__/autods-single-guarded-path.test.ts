import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/**
 * P0 — "no AutoDS order without a reservation". The ONLY network call that creates an AutoDS order must run INSIDE
 * `guardSupplierPurchase` (claim `order:<id>`, policy `autods` closed by default, daily quota, order money fence).
 * Fails if any other file reaches AutoDS's create-order endpoint, or if the call moves out of the guarded callback.
 */
function* files(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    if (/node_modules|__tests__|\.next/.test(p)) continue
    if (statSync(p).isDirectory()) yield* files(p)
    else if (/\.(ts|tsx)$/.test(n)) yield p
  }
}

describe("AutoDS: one create-order path, always under the purchase reservation", () => {
  it("createOrderUrl is used by lib/autods/submit-paid-order.ts only (config excepted)", () => {
    const users = [...files("lib"), ...files("app")].filter((f) => readFileSync(f, "utf8").includes("createOrderUrl"))
    expect(users.sort()).toEqual(["lib/autods/config.ts", "lib/autods/submit-paid-order.ts"])
  })
  it("the POST happens inside the guardSupplierPurchase callback, after the reservation, never retried", () => {
    const src = readFileSync("lib/autods/submit-paid-order.ts", "utf8")
    const guard = src.indexOf("guardSupplierPurchase<Sent>(")
    const post = src.indexOf("postAutoDsOrder(config.createOrderUrl")
    expect(guard).toBeGreaterThan(0)
    expect(post).toBeGreaterThan(guard)
    expect(src.match(/postAutoDsOrder\(config\.createOrderUrl/g)).toHaveLength(1)
    expect(src).toContain('keys: [`order:${orderId}`]')
    // an uncertain outcome is never retryable from this function
    expect(src).toContain('if (o.kind === "uncertain") return { ok: false, error: `uncertain:${o.error}`, retryable: false }')
  })
  it("the WooCommerce order feed reads no order (disabled by design, N1/N2)", () => {
    const src = readFileSync("lib/woocommerce-compat/rest-handlers.ts", "utf8")
    const list = src.slice(src.indexOf("export async function wooCommerceListOrders"), src.indexOf("function mapAffisellOrderToWooCommerce"))
    expect(list).not.toMatch(/prisma\./)
    const get = src.slice(src.indexOf("export async function wooCommerceGetOrder"))
    expect(get.slice(0, get.indexOf("\n}\n"))).not.toMatch(/prisma\./)
  })
})
