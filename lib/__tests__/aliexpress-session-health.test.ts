import { readFileSync } from "node:fs"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))

const findUnique = vi.hoisted(() => vi.fn())
const upsert = vi.hoisted(() => vi.fn())
const findManyUsers = vi.hoisted(() => vi.fn())
const findFirstNotification = vi.hoisted(() => vi.fn())
const createNotification = vi.hoisted(() => vi.fn())
vi.mock("@/lib/prisma", () => ({
  prisma: {
    platformOAuthCredential: { findUnique, upsert },
    user: { findMany: findManyUsers },
    notification: { findFirst: findFirstNotification, create: createNotification },
  },
  fulfillmentPrisma: { platformOAuthCredential: { upsert } },
}))
vi.mock("@/lib/crypto", () => ({
  hasEncryptionKey: () => true,
  encryptString: (s: string) => `enc(${s})`,
  decryptString: (s: string) => s.replace(/^enc\((.*)\)$/, "$1"),
}))

import {
  isRevokedAliExpressRefresh,
  REFRESH_EXPIRED_MARGIN_MS,
  storedRefreshIsExpired,
} from "@/lib/aliexpress-session-health"

const HOUR = 3600_000
const row = (over: Record<string, unknown> = {}) => ({
  accessTokenEncrypted: "enc(access_db)",
  refreshTokenEncrypted: "enc(refresh_db)",
  accessExpiresAt: new Date(Date.now() + 2 * HOUR),
  refreshExpiresAt: new Date(Date.now() + 30 * HOUR),
  accountHint: null,
  ...over,
})

/** The exact final error of every production run since 27/11/2026 (Vercel logs, 19:00:13 on 30/11). */
const PROD_ERROR =
  "AliExpress refresh token rejected — did not return an access_token (The specified refresh token is invalid or expired)"

describe("what counts as a dead session (pure)", () => {
  it("the production rejection and the usual permanent answers are dead", () => {
    for (const m of [
      PROD_ERROR,
      "AliExpress refresh token rejected — did not return an access_token (invalid refresh token)",
      "AliExpress refresh token rejected — did not return an access_token (refresh_token invalid)",
      "AliExpress refresh token rejected — did not return an access_token (IllegalRefreshToken)",
      "AliExpress refresh token rejected — did not return an access_token (invalid_grant)",
      "No refresh_token available (DB or env)",
    ]) {
      expect(isRevokedAliExpressRefresh(new Error(m)), m).toBe(true)
    }
  })

  it("signing, gateway, network and unknown rejections are NOT dead (a fix or a retry can help)", () => {
    for (const m of [
      "AliExpress refresh token rejected — did not return an access_token (The timestamp is invalid or malformed)",
      "AliExpress refresh token rejected — did not return an access_token (Invalid signature)",
      "AliExpress refresh token rejected — did not return an access_token (keys: none)",
      "AliExpress token refresh non-JSON (HTTP 200)",
      "AliExpress token refresh timed out",
      "The specified access token is invalid or expired",
      "",
    ]) {
      expect(isRevokedAliExpressRefresh(new Error(m)), m).toBe(false)
    }
    expect(isRevokedAliExpressRefresh(undefined)).toBe(false)
    expect(isRevokedAliExpressRefresh({ message: PROD_ERROR })).toBe(false) // not an Error, not a string
  })

  it("stored refresh expiry: past by more than the margin only; unknown expiry never counts", () => {
    const now = Date.parse("2026-11-30T19:00:00Z")
    expect(storedRefreshIsExpired(new Date(now - REFRESH_EXPIRED_MARGIN_MS - 1), now)).toBe(true)
    expect(storedRefreshIsExpired(new Date(now - REFRESH_EXPIRED_MARGIN_MS + 1), now)).toBe(false)
    expect(storedRefreshIsExpired(new Date(now + HOUR), now)).toBe(false)
    expect(storedRefreshIsExpired(null, now)).toBe(false)
    expect(storedRefreshIsExpired(new Date("nope"), now)).toBe(false)
  })
})

describe("refresh job on a dead session: one clear answer, no retry storm, no write", () => {
  const alert = vi.fn()
  beforeEach(() => {
    vi.resetModules()
    findUnique.mockReset()
    upsert.mockReset()
    alert.mockReset()
    vi.doMock("@/lib/aliexpress-session-alert.server", () => ({ alertAdminsAliExpressSession: alert }))
    vi.stubEnv("ALIEXPRESS_APP_KEY", "k")
    vi.stubEnv("ALIEXPRESS_APP_SECRET", "s")
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "log").mockImplementation(() => {})
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    vi.doUnmock("@/lib/aliexpress-session-alert.server")
    vi.restoreAllMocks()
  })

  it("AliExpress rejects the refresh token (production case) → 200 reconnect_required, one alert, nothing written", async () => {
    findUnique.mockResolvedValue(row())
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ code: "IllegalRefreshToken", message: "The specified refresh token is invalid or expired" }),
    }))
    vi.stubGlobal("fetch", fetchMock)
    const { runAliExpressRefreshJob } = await import("@/lib/aliexpress-refresh-job.server")
    const res = await runAliExpressRefreshJob("[test]")
    expect(res.status).toBe(200) // curl -f: no --retry, no failed GitHub job, no e-mail
    expect(res.body).toMatchObject({ ok: false, reconnect_required: true, reason: "refresh_rejected", reconnect_path: "/api/aliexpress/oauth/start" })
    expect(alert).toHaveBeenCalledTimes(1)
    expect(alert).toHaveBeenCalledWith("reconnect_required", expect.stringMatching(/invalid or expired/))
    expect(upsert).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalled() // the mechanism still tried: a reconnection made in between would have worked
  })

  it("stored refresh expiry already past → no call to AliExpress at all, 200 reconnect_required", async () => {
    findUnique.mockResolvedValue(row({ refreshExpiresAt: new Date(Date.now() - 3 * 24 * HOUR) }))
    const fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)
    const { runAliExpressRefreshJob } = await import("@/lib/aliexpress-refresh-job.server")
    const res = await runAliExpressRefreshJob("[test]")
    expect(res).toMatchObject({ status: 200, body: { reconnect_required: true, reason: "refresh_expired" } })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
    expect(alert).toHaveBeenCalledWith("reconnect_required", expect.any(String))
  })

  it("?force=1 still calls AliExpress even when the stored expiry is past", async () => {
    findUnique.mockResolvedValue(row({ refreshExpiresAt: new Date(Date.now() - 3 * 24 * HOUR) }))
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ message: "The specified refresh token is invalid or expired" }) }))
    vi.stubGlobal("fetch", fetchMock)
    const { runAliExpressRefreshJob } = await import("@/lib/aliexpress-refresh-job.server")
    const res = await runAliExpressRefreshJob("[test]", { force: true })
    expect(fetchMock).toHaveBeenCalled()
    expect(res.body).toMatchObject({ reconnect_required: true, reason: "refresh_rejected" })
  })

  it("after a reconnection (new tokens stored) the same job refreshes normally — nothing to reset", async () => {
    findUnique.mockResolvedValue(
      row({ accessExpiresAt: new Date(Date.now() + 10 * HOUR), refreshExpiresAt: new Date(Date.now() + 40 * HOUR) }),
    )
    upsert.mockResolvedValue({})
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ access_token: "new_a", refresh_token: "new_r", expires_in: 86400, refresh_expires_in: 172800 }),
      })),
    )
    const { runAliExpressRefreshJob } = await import("@/lib/aliexpress-refresh-job.server")
    const res = await runAliExpressRefreshJob("[test]")
    expect(res).toMatchObject({ status: 200, body: { ok: true, persisted: true } })
    expect(alert).not.toHaveBeenCalled()
  })

  it("a transient failure is still an error (5xx → retried) and never called a dead session", async () => {
    findUnique.mockResolvedValue(row())
    vi.stubGlobal("fetch", vi.fn(async () => { throw Object.assign(new Error("aborted"), { name: "AbortError" }) }))
    const { runAliExpressRefreshJob } = await import("@/lib/aliexpress-refresh-job.server")
    const res = await runAliExpressRefreshJob("[test]")
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(res.body.reconnect_required).toBeUndefined()
    expect(alert).not.toHaveBeenCalledWith("reconnect_required", expect.anything())
  })

  it("an unknown rejection (signing problem) stays a 502 + refresh_failed alert — not silenced", async () => {
    findUnique.mockResolvedValue(row())
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ message: "The timestamp is invalid or malformed" }) })),
    )
    const { runAliExpressRefreshJob } = await import("@/lib/aliexpress-refresh-job.server")
    const res = await runAliExpressRefreshJob("[test]")
    expect(res.status).toBe(502)
    expect(alert).toHaveBeenCalledWith("refresh_failed", expect.any(String))
  })
})

describe("admin alert for a dead session: at most once a week", () => {
  beforeEach(() => {
    vi.resetModules()
    findManyUsers.mockReset().mockResolvedValue([{ id: "admin_1" }])
    findFirstNotification.mockReset()
    createNotification.mockReset().mockResolvedValue({})
  })

  it("looks back 7 days for reconnect_required (24 h for the other kinds)", async () => {
    findFirstNotification.mockResolvedValue(null)
    const { alertAdminsAliExpressSession, ALERT_DEDUPE_MS } = await import("@/lib/aliexpress-session-alert.server")
    expect(ALERT_DEDUPE_MS.reconnect_required).toBe(7 * 24 * HOUR)
    expect(ALERT_DEDUPE_MS.refresh_failed).toBe(24 * HOUR)
    const before = Date.now()
    await alertAdminsAliExpressSession("reconnect_required", "x")
    const since = (findFirstNotification.mock.calls[0][0] as { where: { createdAt: { gte: Date } } }).where.createdAt.gte
    expect(before - since.getTime()).toBeGreaterThanOrEqual(7 * 24 * HOUR - 1000)
    expect(createNotification).toHaveBeenCalledTimes(1)
    expect((createNotification.mock.calls[0][0] as { data: { message: string } }).data.message).toMatch(/reprendra seul après reconnexion/)
  })

  it("a recent alert of the same kind → nothing created", async () => {
    findFirstNotification.mockResolvedValue({ id: "n1" })
    const { alertAdminsAliExpressSession } = await import("@/lib/aliexpress-session-alert.server")
    await alertAdminsAliExpressSession("reconnect_required")
    expect(createNotification).not.toHaveBeenCalled()
  })
})

describe("the scheduled triggers stay in place (owner decision 30/11: keep the refresh)", () => {
  it("GitHub Actions (every 3 h) and the Vercel cron (every 6 h) still call the refresh route", () => {
    expect(readFileSync(".github/workflows/scheduled-crons.yml", "utf8")).toMatch(/\/api\/cron\/aliexpress-refresh/)
    const crons = (JSON.parse(readFileSync("vercel.json", "utf8")) as { crons: { path: string }[] }).crons
    expect(crons.some((c) => c.path === "/api/cron/aliexpress-refresh")).toBe(true)
  })
})
