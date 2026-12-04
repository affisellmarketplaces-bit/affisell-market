import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Security regression (2026-12-01): two routes with side effects had no access check.
 * - POST /api/products/translate rewrote the names / descriptions of up to 200 products through the LLM, for anyone.
 * - POST /api/stripe/refresh-onboarding queried Stripe for ANY `accountId` and returned its transfer capability.
 */
const st = vi.hoisted(() => ({
  session: null as null | { user: { id: string; role?: string } },
  ownAccount: "acct_own" as string | null,
  productUpdates: 0,
  stripeCalls: [] as string[],
  userUpdates: [] as unknown[],
}))

vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => st.session) }))
vi.mock("@/lib/admin/require-admin-session", () => ({
  requireAdminSession: vi.fn(async () =>
    st.session?.user.role === "ADMIN"
      ? { ok: true, session: st.session }
      : { ok: false, status: st.session ? 403 : 401, error: st.session ? "forbidden" : "unauthorized" },
  ),
}))
vi.mock("@/lib/ai/groq-client", () => ({ groqChatText: vi.fn(async () => "Translated") }))
vi.mock("@/lib/stripe", () => ({
  getStripeClient: () => ({
    accounts: {
      retrieve: vi.fn(async (id: string) => {
        st.stripeCalls.push(id)
        return { capabilities: { transfers: "active" } }
      }),
    },
  }),
}))
vi.mock("@/lib/stripe-webhook-observability", () => ({ logStripeWebhookInfo: vi.fn() }))
vi.mock("@/lib/prisma", () => ({
  prisma: {
    product: {
      findMany: vi.fn(async () => [{ id: "p1", name: "Robe femme", description: "Livraison France" }]),
      update: vi.fn(async () => {
        st.productUpdates += 1
        return {}
      }),
    },
    user: {
      findUnique: vi.fn(async () => ({ stripeAccountId: st.ownAccount })),
      updateMany: vi.fn(async (args: unknown) => {
        st.userUpdates.push(args)
        return { count: 1 }
      }),
    },
  },
}))

const env = { ...process.env }
beforeEach(() => {
  st.session = null
  st.ownAccount = "acct_own"
  st.productUpdates = 0
  st.stripeCalls = []
  st.userUpdates = []
  process.env.CRON_SECRET = "cron-secret-for-tests-123456"
  process.env.VERCEL = "1"
})
afterEach(() => {
  process.env = { ...env }
})

const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  new Request(`https://affisell.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })

describe("POST /api/products/translate — admin or cron only", () => {
  it("anonymous → 401 and no product is touched", async () => {
    const { POST } = await import("@/app/api/products/translate/route")
    expect((await POST(post("/api/products/translate"))).status).toBe(401)
    expect(st.productUpdates).toBe(0)
  })

  it("a signed-in non-admin → 403, no product touched; an admin may run it", async () => {
    const { POST } = await import("@/app/api/products/translate/route")
    st.session = { user: { id: "u1", role: "SUPPLIER" } }
    expect((await POST(post("/api/products/translate"))).status).toBe(403)
    expect(st.productUpdates).toBe(0)
    st.session = { user: { id: "a1", role: "ADMIN" } }
    expect((await POST(post("/api/products/translate"))).status).toBe(200)
  })
})

describe("POST /api/stripe/refresh-onboarding — the caller's own account only", () => {
  it("anonymous → 401, Stripe is not called", async () => {
    const { POST } = await import("@/app/api/stripe/refresh-onboarding/route")
    expect((await POST(post("/api/stripe/refresh-onboarding", { accountId: "acct_victim" }))).status).toBe(401)
    expect(st.stripeCalls).toEqual([])
  })

  it("someone else's accountId → 403, Stripe is not called, nothing written", async () => {
    const { POST } = await import("@/app/api/stripe/refresh-onboarding/route")
    st.session = { user: { id: "u1" } }
    expect((await POST(post("/api/stripe/refresh-onboarding", { accountId: "acct_victim" }))).status).toBe(403)
    expect(st.stripeCalls).toEqual([])
    expect(st.userUpdates).toEqual([])
  })

  it("own account (sent or not) → synced, and the write is scoped to the caller", async () => {
    const { POST } = await import("@/app/api/stripe/refresh-onboarding/route")
    st.session = { user: { id: "u1" } }
    expect((await POST(post("/api/stripe/refresh-onboarding", { accountId: "acct_own" }))).status).toBe(200)
    expect((await POST(post("/api/stripe/refresh-onboarding", {}))).status).toBe(200)
    expect(st.stripeCalls).toEqual(["acct_own", "acct_own"])
    expect(JSON.stringify(st.userUpdates[0])).toContain('"id":"u1"')
  })

  it("a user without a Stripe account → 400, Stripe is not called", async () => {
    const { POST } = await import("@/app/api/stripe/refresh-onboarding/route")
    st.session = { user: { id: "u1" } }
    st.ownAccount = null
    expect((await POST(post("/api/stripe/refresh-onboarding", { accountId: "acct_x" }))).status).toBe(400)
    expect(st.stripeCalls).toEqual([])
  })
})
