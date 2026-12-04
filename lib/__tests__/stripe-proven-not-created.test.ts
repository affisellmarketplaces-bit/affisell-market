import Stripe from "stripe"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/prisma", () => ({ prisma: {} }))

import { isProvenNotCreated } from "@/lib/stripe-lightning"
import { isStripeProvenNotCreated } from "@/lib/stripe-proven-not-created"

/** ONE rule for the money paths (A's review of #79, R1): the shared module and Lightning must never diverge. */
describe("isStripeProvenNotCreated ≡ Lightning's isProvenNotCreated", () => {
  const types = [
    Stripe.errors.StripeInvalidRequestError,
    Stripe.errors.StripeCardError,
    Stripe.errors.StripePermissionError,
    Stripe.errors.StripeAuthenticationError,
    Stripe.errors.StripeRateLimitError,
    Stripe.errors.StripeIdempotencyError,
    Stripe.errors.StripeAPIError,
    Stripe.errors.StripeConnectionError,
  ]
  const statuses = [undefined, 200, 400, 402, 403, 404, 409, 429, 500, 503]
  it("same verdict on every Stripe error type × status, and on non-Stripe errors", () => {
    let n = 0
    for (const C of types)
      for (const statusCode of statuses) {
        const e = new C({ message: "x", type: "api_error", statusCode } as never)
        expect(isStripeProvenNotCreated(e), `${C.name} ${statusCode}`).toBe(isProvenNotCreated(e))
        n++
      }
    for (const e of [new Error("db"), null, undefined, { statusCode: 400 }, { type: "StripeInvalidRequestError", statusCode: 409 }])
      expect(isStripeProvenNotCreated(e)).toBe(isProvenNotCreated(e))
    expect(n).toBe(80)
  })
})
