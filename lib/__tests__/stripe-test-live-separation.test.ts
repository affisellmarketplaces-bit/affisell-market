import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import {
  __resetStripeModeWarningForTests,
  assertStripeKeyMode,
  checkStripeMode,
  declaredStripeMode,
  eventModeMatchesKey,
  StripeModeMismatchError,
  stripeKeyModeOf,
} from "@/lib/stripe-mode"

describe("Stripe Test / Live separation — pure rules", () => {
  it("reads a key's mode from its prefix only (secret and restricted keys)", () => {
    expect(["sk_test_x", "rk_test_x", "sk_live_x", "rk_live_x", "pk_test_x", "", undefined].map(stripeKeyModeOf)).toEqual([
      "test",
      "test",
      "live",
      "live",
      "unknown",
      "unknown",
      "unknown",
    ])
  })

  it("AFFISELL_STRIPE_MODE accepts exactly test | live", () => {
    expect([declaredStripeMode("test"), declaredStripeMode(" live "), declaredStripeMode("LIVE"), declaredStripeMode(undefined)]).toEqual([
      "test",
      "live",
      null,
      null,
    ])
  })

  it("a declared environment refuses a key of the other mode, and a key whose mode cannot be read", () => {
    expect(checkStripeMode("test", "live")).toMatchObject({ ok: false, reason: "key_mode_mismatch" })
    expect(checkStripeMode("live", "test")).toMatchObject({ ok: false, reason: "key_mode_mismatch" })
    expect(checkStripeMode("unknown", "test")).toMatchObject({ ok: false, reason: "key_mode_unknown" })
    expect(checkStripeMode("test", "test")).toEqual({ ok: true, mode: "test", declared: true })
    expect(checkStripeMode("live", "live")).toEqual({ ok: true, mode: "live", declared: true })
  })

  it("ambiguity never moves money: an unreadable key is refused even undeclared; LIVE requires an explicit declaration", () => {
    expect(checkStripeMode("unknown", null)).toMatchObject({ ok: false, reason: "key_mode_unknown" })
    expect(checkStripeMode("live", null)).toMatchObject({ ok: false, reason: "live_requires_declaration" })
    expect(checkStripeMode("test", null)).toEqual({ ok: true, mode: "test", declared: false })
  })

  it("an event is processed only by a key of the same mode; a missing livemode is refused (fail closed)", () => {
    expect(eventModeMatchesKey(false, "test")).toBe(true)
    expect(eventModeMatchesKey(true, "live")).toBe(true)
    expect(eventModeMatchesKey(true, "test")).toBe(false)
    expect(eventModeMatchesKey(false, "live")).toBe(false)
    expect(eventModeMatchesKey(undefined, "live")).toBe(false)
    expect(eventModeMatchesKey(undefined, "unknown")).toBe(true)
  })

  it("assertStripeKeyMode throws on a declared mismatch, only warns while undeclared, never prints the key", () => {
    __resetStripeModeWarningForTests()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(() => assertStripeKeyMode("sk_test_SECRET", { AFFISELL_STRIPE_MODE: "live" })).toThrow(StripeModeMismatchError)
    try {
      assertStripeKeyMode("sk_test_SECRET", { AFFISELL_STRIPE_MODE: "live" })
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("SECRET")
    }
    expect(assertStripeKeyMode("sk_test_SECRET", {})).toBe("test")
    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET")
    warn.mockRestore()
  })
})

describe("getStripeClient — the single client of every money path fails closed", () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  it("refuses a test key in an environment declared live (payouts, reconcilers, refunds all go through it)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_abc"
    process.env.AFFISELL_STRIPE_MODE = "live"
    const { getStripeClient } = await import("@/lib/stripe")
    expect(() => getStripeClient()).toThrow(StripeModeMismatchError)
  })

  it("refuses a live key in an environment declared test", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_abc"
    process.env.AFFISELL_STRIPE_MODE = "test"
    const { getStripeClient } = await import("@/lib/stripe")
    expect(() => getStripeClient()).toThrow(StripeModeMismatchError)
  })

  it("refuses a LIVE key when the environment declared nothing (real money needs AFFISELL_STRIPE_MODE=live)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_abc"
    delete process.env.AFFISELL_STRIPE_MODE
    const { getStripeClient } = await import("@/lib/stripe")
    expect(() => getStripeClient()).toThrow(StripeModeMismatchError)
  })

  it("accepts a matching key", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_abc"
    process.env.AFFISELL_STRIPE_MODE = "test"
    const { getStripeClient } = await import("@/lib/stripe")
    expect(getStripeClient()).toBeTruthy()
  })
})

// ---- webhook route: a test event never reaches the processor of a live environment (and the reverse) ----

const proc = vi.hoisted(() => ({ calls: 0, livemode: false as boolean | undefined }))
vi.mock("@/lib/stripe-webhook-processor", () => ({
  processStripeWebhookEvent: vi.fn(async () => {
    proc.calls++
    return { orderId: null, status: "success", error: null }
  }),
}))
vi.mock("@/lib/prisma", () => ({ prisma: { processedWebhook: { findUnique: vi.fn(async () => null) } } }))
vi.mock("@/lib/transfers/enqueue-job", () => ({ enqueueProcessTransfersJob: vi.fn() }))
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: vi.fn() }))
vi.mock("stripe", () => ({
  default: class {
    webhooks = {
      constructEvent: () => ({ id: "evt_1", type: "charge.refunded", livemode: proc.livemode, data: { object: {} } }),
    }
  },
}))

describe("Stripe webhook — mode of each event", () => {
  const saved = { ...process.env }
  // The route pulls a large module graph: load it once, outside the per-test budget.
  beforeAll(async () => {
    await import("@/app/api/webhooks/stripe/route")
  }, 60_000)
  beforeEach(() => {
    proc.calls = 0
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_x"
    delete process.env.AFFISELL_STRIPE_MODE
  })
  afterEach(() => {
    process.env = { ...saved }
  })

  const call = async () => {
    const { POST } = await import("@/app/api/webhooks/stripe/route")
    const { NextRequest } = await import("next/server")
    return POST(new NextRequest("http://t/api/webhooks/stripe", { method: "POST", body: "{}", headers: { "stripe-signature": "sig" } }))
  }

  it("a LIVE event reaching a TEST-key environment is refused with 503 (Stripe retries; nothing processed)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_abc"
    proc.livemode = true
    const res = await call()
    expect(res.status).toBe(503)
    expect(proc.calls).toBe(0)
  })

  it("a TEST event reaching a LIVE-key environment is refused the same way", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_abc"
    process.env.AFFISELL_STRIPE_MODE = "live"
    proc.livemode = false
    expect((await call()).status).toBe(503)
    expect(proc.calls).toBe(0)
  })

  it("a LIVE key with no declaration: the webhook processes nothing and answers 503 (Stripe retries)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_abc"
    proc.livemode = true
    expect((await call()).status).toBe(503)
    expect(proc.calls).toBe(0)
  })

  it("an event of the key's own mode is processed", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_abc"
    proc.livemode = false
    expect((await call()).status).toBe(200)
    expect(proc.calls).toBe(1)
  })
})

describe("invariant — no money path can bypass the Test / Live barrier", () => {
  it("only lib/stripe.ts constructs a Stripe client in app/ and lib/ (everything else goes through getStripeClient)", async () => {
    const { execSync } = await import("node:child_process")
    const hits = execSync("git grep -lE 'new Stripe\\(' -- 'app/**/*.ts' 'app/**/*.tsx' 'lib/**/*.ts' ':!lib/__tests__/**' || true", {
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean)
    expect(hits).toEqual(["lib/stripe.ts"])
  })
})
