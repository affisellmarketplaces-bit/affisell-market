import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { AE_OAUTH_STATE_TTL_MS, issueAeOAuthState, verifyAeOAuthState } from "@/lib/aliexpress-oauth-state"

const SECRET = "test-secret-0123456789abcdef"

describe("AliExpress OAuth state (SEC-04) — pure", () => {
  const t0 = 1_800_000_000_000
  const issued = () => issueAeOAuthState("admin-1", SECRET, t0)

  it("accepts the admin who started the flow, with or without an echoed state", () => {
    const { state, cookieValue } = issued()
    expect(verifyAeOAuthState({ cookieValue, returnedState: state, currentAdminUserId: "admin-1", secret: SECRET, nowMs: t0 + 1 })).toEqual({ ok: true, stateEchoed: true })
    expect(verifyAeOAuthState({ cookieValue, returnedState: null, currentAdminUserId: "admin-1", secret: SECRET, nowMs: t0 + 1 })).toEqual({ ok: true, stateEchoed: false })
  })

  it("refuses everything else", () => {
    const { state, cookieValue } = issued()
    const base: { cookieValue: string | null; returnedState: string | null; currentAdminUserId: string; secret: string; nowMs: number } = { cookieValue, returnedState: state, currentAdminUserId: "admin-1", secret: SECRET, nowMs: t0 + 1 }
    const reason = (o: Partial<typeof base>) => {
      const v = verifyAeOAuthState({ ...base, ...o })
      return v.ok ? "ok" : v.reason
    }
    expect(reason({ cookieValue: null })).toBe("no_cookie")
    expect(reason({ cookieValue: "garbage" })).toBe("bad_cookie")
    expect(reason({ cookieValue: cookieValue.slice(0, -2) + "xx" })).toBe("bad_signature")
    expect(reason({ secret: "another-secret-0123456789" })).toBe("bad_signature")
    expect(reason({ secret: "" })).toBe("no_secret")
    expect(reason({ nowMs: t0 + AE_OAUTH_STATE_TTL_MS + 1 })).toBe("expired")
    expect(reason({ currentAdminUserId: "admin-2" })).toBe("other_admin")
    expect(reason({ returnedState: "attacker-state" })).toBe("state_mismatch")
    // A cookie whose payload was edited (other admin id) no longer matches its signature.
    const [body, sig] = cookieValue.split(".")
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), u: "admin-2" })).toString("base64url")
    expect(reason({ cookieValue: `${forged}.${sig}`, currentAdminUserId: "admin-2" })).toBe("bad_signature")
  })

  it("every state is random", () => {
    expect(issued().state).not.toBe(issued().state)
  })
})

// The first test imports the route modules cold (auth, prisma stand-in, Next server): ~5 s on a loaded runner,
// over Vitest's 5 s default — seen when run alongside other suites (04/12). The logic itself is instant.
describe("routes (SEC-04)", { timeout: 30_000 }, () => {
  const exchange = vi.fn()
  let session: { user: { id: string; role: string } } | null = null

  beforeEach(() => {
    vi.resetModules()
    exchange.mockReset()
    session = null
    vi.stubEnv("AUTH_SECRET", SECRET)
    vi.stubEnv("ALIEXPRESS_APP_KEY", "appkey")
    vi.stubEnv("ALIEXPRESS_APP_SECRET", "appsecret")
    vi.stubEnv("CRON_SECRET", "cron-secret-for-tests")
    vi.doMock("@/auth", () => ({ auth: async () => session }))
    // Hermetic: these route tests must never reach a real database nor the real token store.
    vi.doMock("@/lib/prisma", () => ({ prisma: {} }))
    vi.doMock("@/lib/aliexpress-token-store", () => ({
      saveAliExpressTokens: vi.fn(async () => ({ ok: true })),
      loadAliExpressTokenState: vi.fn(async () => ({ status: "missing" })),
    }))
    vi.doMock("@/lib/aliexpress-oauth-token-exchange", async (orig) => ({
      ...(await orig<typeof import("@/lib/aliexpress-oauth-token-exchange")>()),
      exchangeAliExpressAuthorizationCode: exchange,
    }))
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "log").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it("start refuses an anonymous visitor and a non-admin", async () => {
    const { GET } = await import("@/app/api/aliexpress/oauth/start/route")
    expect((await GET(new Request("https://affisell.com/api/aliexpress/oauth/start"))).status).toBe(401)
    session = { user: { id: "u1", role: "SUPPLIER" } }
    expect((await GET(new Request("https://affisell.com/api/aliexpress/oauth/start"))).status).toBe(403)
  })

  it("start (admin) sends a state to AliExpress and sets the signed, httpOnly cookie", async () => {
    session = { user: { id: "admin-1", role: "ADMIN" } }
    const { GET } = await import("@/app/api/aliexpress/oauth/start/route")
    const res = await GET(new Request("https://affisell.com/api/aliexpress/oauth/start?format=json"))
    const body = (await res.json()) as { authorizeUrl: string }
    expect(body.authorizeUrl).toMatch(/[?&]state=[A-Za-z0-9_-]{20,}/)
    const cookie = res.headers.get("set-cookie") ?? ""
    expect(cookie).toContain("affisell_ae_oauth_state=")
    expect(cookie.toLowerCase()).toContain("httponly")
    expect(cookie.toLowerCase()).toContain("samesite=lax")
  })

  it("callback: an attacker's code is NEVER exchanged nor stored (no admin, or admin without the start cookie)", async () => {
    const { GET } = await import("@/app/api/aliexpress/oauth/callback/route")
    const anon = await GET(new Request("https://affisell.com/api/aliexpress/oauth/callback?code=ATTACKER&format=json"))
    expect(anon.status).toBe(403)
    session = { user: { id: "admin-1", role: "ADMIN" } } // login-CSRF: admin opens a forged link
    const forged = await GET(new Request("https://affisell.com/api/aliexpress/oauth/callback?code=ATTACKER&format=json"))
    expect(forged.status).toBe(403)
    expect(exchange).not.toHaveBeenCalled()
  })

  it("callback: the admin who started the flow gets the exchange", async () => {
    session = { user: { id: "admin-1", role: "ADMIN" } }
    const { issueAeOAuthState } = await import("@/lib/aliexpress-oauth-state")
    const { state, cookieValue } = issueAeOAuthState("admin-1", SECRET)
    exchange.mockResolvedValue({ ok: false, error: "x", httpStatus: 400, attempts: [], bodyText: "", body: null })
    const { GET } = await import("@/app/api/aliexpress/oauth/callback/route")
    await GET(
      new Request(`https://affisell.com/api/aliexpress/oauth/callback?code=GOOD&state=${state}&format=json`, {
        headers: { cookie: `affisell_ae_oauth_state=${encodeURIComponent(cookieValue)}` },
      }),
    )
    expect(exchange).toHaveBeenCalledTimes(1)
  })

  it("callback: an ops caller holding the setup / cron secret keeps its path (scripts)", async () => {
    exchange.mockResolvedValue({ ok: false, error: "x", httpStatus: 400, attempts: [], bodyText: "", body: null })
    const { GET } = await import("@/app/api/aliexpress/oauth/callback/route")
    await GET(
      new Request("https://affisell.com/api/aliexpress/oauth/callback?code=OPS&format=json", {
        headers: { "x-cron-secret": "cron-secret-for-tests" },
      }),
    )
    expect(exchange).toHaveBeenCalledTimes(1)
  })
})
