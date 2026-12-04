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

vi.mock("@/lib/logger", () => ({
  clientIpFromRequest: () => "127.0.0.1",
  errorMessage: (e: unknown) => String(e),
  errorStackSnippet: () => "",
  flushLogs: vi.fn(async () => {}),
  logger: { info: vi.fn(async () => {}), warn: vi.fn(async () => {}), error: vi.fn(async () => {}) },
}))
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }))

describe("legacy Stripe webhook /api/stripe/webhook — same Test / Live barrier", () => {
  const saved = { ...process.env }
  beforeAll(async () => {
    await import("@/app/api/stripe/webhook/route")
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
    const { POST } = await import("@/app/api/stripe/webhook/route")
    return POST(new Request("http://t/api/stripe/webhook", { method: "POST", body: "{}", headers: { "stripe-signature": "sig" } }))
  }

  it("a LIVE event reaching a TEST-key environment: 503, processor never called", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_abc"
    proc.livemode = true
    expect((await call()).status).toBe(503)
    expect(proc.calls).toBe(0)
  })
  it("a TEST event reaching a LIVE-key environment: 503", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_abc"
    process.env.AFFISELL_STRIPE_MODE = "live"
    proc.livemode = false
    expect((await call()).status).toBe(503)
    expect(proc.calls).toBe(0)
  })
  it("an event without livemode is refused (fail closed)", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_test_abc"
    proc.livemode = undefined
    expect((await call()).status).toBe(503)
    expect(proc.calls).toBe(0)
  })
  it("a LIVE key with no declaration, or a declared mismatch: 503 before anything is read", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_abc"
    proc.livemode = true
    expect((await call()).status).toBe(503)
    process.env.STRIPE_SECRET_KEY = "sk_test_abc"
    process.env.AFFISELL_STRIPE_MODE = "live"
    proc.livemode = false
    expect((await call()).status).toBe(503)
    expect(proc.calls).toBe(0)
  })
  it("an unreadable key: 503", async () => {
    process.env.STRIPE_SECRET_KEY = "pk_test_publishable"
    proc.livemode = false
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

describe("scripts — assertScriptStripeKey applies the same rules outside Next", () => {
  it('purpose "app" decides exactly like checkStripeMode for every key / declaration', async () => {
    const { scriptStripeKeyVerdict } = await import("../../scripts/lib/stripe-script-key.mjs")
    const keys = ["sk_test_a", "rk_test_a", "sk_live_a", "rk_live_a", "pk_test_a", "", "whatever"]
    const decls = [undefined, "", "test", "live", "LIVE", " live "]
    for (const k of keys) {
      for (const d of decls) {
        const app = scriptStripeKeyVerdict(k, { AFFISELL_STRIPE_MODE: d }, "app")
        const ref = checkStripeMode(stripeKeyModeOf(k), declaredStripeMode(d))
        expect({ k, d, ok: app.ok }).toEqual({ k, d, ok: ref.ok })
        if (!app.ok && !ref.ok) expect(app.reason).toBe(ref.reason)
      }
    }
  })
  it('"fixture" accepts only a TEST key, even in an environment declared live', async () => {
    const { scriptStripeKeyVerdict } = await import("../../scripts/lib/stripe-script-key.mjs")
    expect(scriptStripeKeyVerdict("sk_test_a", {}, "fixture").ok).toBe(true)
    expect(scriptStripeKeyVerdict("sk_live_a", { AFFISELL_STRIPE_MODE: "live" }, "fixture")).toMatchObject({ ok: false, reason: "fixture_requires_test_key" })
    expect(scriptStripeKeyVerdict("nope", {}, "fixture").ok).toBe(false)
  })
  it('"read" refuses only an unreadable key; the thrown message never contains the key', async () => {
    const { assertScriptStripeKey, scriptStripeKeyVerdict } = await import("../../scripts/lib/stripe-script-key.mjs")
    expect(scriptStripeKeyVerdict("sk_live_a", {}, "read").ok).toBe(true)
    expect(() => assertScriptStripeKey("sk_secretvalue_123", "read", {})).toThrow(/key mode: unknown/)
    try {
      assertScriptStripeKey("sk_live_SECRET123", "fixture", {})
    } catch (e) {
      expect(String(e)).not.toContain("SECRET123")
    }
  })
})

describe("Medusa backend — same Test / Live rule at boot (payment module not loaded when refused)", () => {
  it("medusaStripeModeVerdict decides exactly like checkStripeMode for every key / declaration", async () => {
    const { medusaStripeModeVerdict } = await import("../../medusa-backend/src/lib/stripe-mode-guard")
    for (const k of ["sk_test_a", "rk_test_a", "sk_live_a", "rk_live_a", "pk_test_a", "", "x"]) {
      for (const d of [undefined, "", "test", "live", "LIVE", " live "]) {
        const m = medusaStripeModeVerdict(k, d)
        const ref = checkStripeMode(stripeKeyModeOf(k), declaredStripeMode(d))
        expect({ k, d, ok: m.ok }).toEqual({ k, d, ok: ref.ok })
        if (!m.ok && !ref.ok) expect(m.reason).toBe(ref.reason)
      }
    }
  })
  it("medusa-config.ts loads the payment-stripe module only behind the verdict", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync("medusa-backend/medusa-config.ts", "utf8")
    expect(src).toMatch(/medusaStripeModeVerdict\(stripeApiKey, process\.env\.AFFISELL_STRIPE_MODE\)/)
    expect(src).toMatch(/if \(stripeApiKey && stripeMode\?\.ok\) \{\s*modules\.push/)
    expect(src.match(/payment-stripe"/g)?.length).toBe(1)
  })
})

describe("invariant — no money path can bypass the Test / Live barrier", () => {
  it("every tracked source file of app/, lib/, workers/ and scripts/ passes the scanner", async () => {
    const { execSync } = await import("node:child_process")
    const { readFileSync } = await import("node:fs")
    const { isScannedFile, scanStripeUsage } = await import("@/lib/stripe-client-invariant")
    const files = execSync("git ls-files -- app lib workers scripts", { encoding: "utf8" }).split("\n").filter(isScannedFile)
    expect(files.length).toBeGreaterThan(500)
    const violations = files.flatMap((f) => scanStripeUsage(f, readFileSync(f, "utf8")))
    expect(violations).toEqual([])
    // Sanity: the scanner does see the real factory and the guarded scripts.
    const { firstStripeConstruction } = await import("@/lib/stripe-client-invariant")
    expect(firstStripeConstruction(readFileSync("lib/stripe.ts", "utf8"))).not.toBeNull()
    expect(firstStripeConstruction(readFileSync("scripts/create-test-order-three-way.ts", "utf8"))).not.toBeNull()
  })

  it("the scanner's own file (the only one excluded from the scan) never imports or requires the stripe package", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync("lib/stripe-client-invariant.ts", "utf8")
    expect(src).not.toMatch(/^\s*import\b[^\n]*["']stripe["']/m)
    expect(src).not.toMatch(/require\(\s*["']stripe["']\s*\)|import\(\s*["']stripe["']\s*\)/)
  })

  // Negative tests: each planted bypass must be caught (removing a protection makes the check fail).
  it.each([
    ["lib/x.ts", 'import Stripe from "stripe"\nexport const s = new Stripe(k)', "client"],
    ["lib/x.ts", 'import S from "stripe"\nconst c = new S(process.env.K!)', "client"],
    ["lib/x.ts", 'import * as StripeNs from "stripe"\nconst c = new StripeNs.default(k)', "client"],
    ["lib/x.ts", 'import Stripe from "stripe"\nconst c = Stripe(k)', "client"],
    ["lib/x.ts", 'const c = require("stripe")(k)', "client"],
    ["lib/x.ts", 'const S = require("stripe")\nconst c = new S(k)', "client"],
    ["lib/x.ts", 'const { default: S } = await import("stripe")', "client"],
    ["app/api/x/route.ts", 'import Stripe from "stripe"\nconst A = Stripe\nconst c = new A(k)', "client"],
    ["workers/w.ts", 'import Stripe from "stripe"\nnew Stripe(k)', "client"],
    ["scripts/s.ts", 'import Stripe from "stripe"\nconst c = new Stripe(k)', "script_guard"],
    ["scripts/s.ts", 'import Stripe from "stripe"\nconst c = new Stripe(k)\nassertScriptStripeKey(k, "read")', "script_guard"],
    ["app/api/hook/route.ts", "const e = stripe.webhooks.constructEvent(b, s, w)", "webhook_mode"],
    ["app/api/hook/route.ts", "const e = stripe.webhooks.constructEvent(b, s, w)\nif (!eventModeMatchesKey(e.livemode, m)) {}", "webhook_mode"],
    ["lib/replay.ts", "await processStripeWebhookEvent(evt)", "processor_caller"],
  ])("catches a planted bypass in %s (%#)", async (file, src, rule) => {
    const { scanStripeUsage } = await import("@/lib/stripe-client-invariant")
    expect(scanStripeUsage(file, src).map((v) => v.rule)).toContain(rule)
  })

  it.each([
    ["lib/x.ts", 'import type Stripe from "stripe"\nlet t: Stripe.Transfer'],
    ["lib/x.ts", 'import Stripe from "stripe"\nif (e instanceof Stripe.errors.StripeError) {}'],
    ["lib/x.ts", '// new Stripe(k) in a comment\nimport type Stripe from "stripe"'],
    ["scripts/s.ts", 'import Stripe from "stripe"\nassertScriptStripeKey(k, "read")\nconst c = new Stripe(k)'],
    ["lib/stripe.ts", 'import Stripe from "stripe"\nexport const c = new Stripe(k)'],
  ])("does not flag legitimate use in %s (%#)", async (file, src) => {
    const { scanStripeUsage } = await import("@/lib/stripe-client-invariant")
    expect(scanStripeUsage(file, src)).toEqual([])
  })

})

describe("invariant — no money path can bypass the Test / Live barrier", () => {
  it("only lib/stripe.ts constructs a Stripe client in app/ and lib/ (everything else goes through getStripeClient)", async () => {
    const { execSync } = await import("node:child_process")
    const hits = execSync("git grep -lE 'new Stripe\\(' -- app lib ':!lib/__tests__' ':!lib/stripe-client-invariant.ts' || true", {
      encoding: "utf8",
    })
      .split("\n")
      .filter(Boolean)
    expect(hits).toEqual(["lib/stripe.ts"])
  })
})
