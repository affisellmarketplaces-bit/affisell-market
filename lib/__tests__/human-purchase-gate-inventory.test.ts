import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

/**
 * Bypass check for the human purchase gate: every route that moves an order to preparing / shipped (or registers
 * tracking) on behalf of a SIGNED-IN person must call `gateHumanFulfilment`. Machine paths (signed webhooks) are
 * listed with their reason: they report a purchase that already happened elsewhere and are covered by C7.
 * A new human route that forgets the gate makes this test fail.
 */
const MACHINE_PATHS: Record<string, string> = {
  "app/api/webhooks/aftership/route.ts": "carrier webhook (signed) — tracking facts, no purchase",
  "app/api/webhooks/supplier-order/route.ts": "supplier REST webhook (signed) — C7 blocks the key",
  "app/api/webhooks/supplier/tracking/route.ts": "supplier tracking webhook (signed) — C7 blocks the key",
}
const WRITES = /status: "(preparing|shipped)"|fulfillmentStatus: "SHIPPED"|onTrackingUpdate\(|writeOrderShipment\(|whereOrderAccepts\("preparing/

describe("human purchase gate — no human fulfilment route bypasses the reservation", () => {
  const files = execFileSync("git", ["ls-files", "app"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => /\.(ts|tsx)$/.test(f) && !f.includes("__tests__"))
  const writers = files.filter((f) => WRITES.test(readFileSync(f, "utf8")))

  it("finds the known writers (guards the scan itself)", () => {
    expect(writers.length).toBeGreaterThanOrEqual(6)
  })
  for (const f of writers) {
    it(f, () => {
      const src = readFileSync(f, "utf8")
      if (MACHINE_PATHS[f]) {
        expect(src).not.toMatch(/await auth\(\)/) // a machine path that grew a signed-in user must be re-classified
        return
      }
      expect(src, `${f} moves orders for a person without gateHumanFulfilment`).toMatch(/gateHumanFulfilment\(/)
    })
  }
})
