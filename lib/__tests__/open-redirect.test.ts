import { describe, expect, it, vi } from "vitest"

import { sanitizeInternalCallbackUrl } from "@/lib/auth-login-portal"

/**
 * Security regression (2026-12-01): open redirects.
 * - /api/legal/gate-sync took `returnTo=//evil.com` and redirected the signed-in user OFF-SITE.
 * - The shared sanitizer accepted "/\\evil.com" and "/<TAB>/evil.com", which browsers resolve to https://evil.com/.
 */
const OFFSITE = [
  "//evil.com",
  "/\\evil.com",
  "/\\/evil.com",
  "\\\\evil.com",
  "/\t/evil.com",
  "/\n/evil.com",
  "/%09/evil.com/../x",
  "https://evil.com//evil.com",
  "javascript:alert(1)",
  "evil.com",
]

describe("sanitizeInternalCallbackUrl — never an off-site destination", () => {
  it.each(OFFSITE)("refuses %j", (raw) => {
    const out = sanitizeInternalCallbackUrl(raw)
    if (out !== null) expect(new URL(out, "https://affisell.com").origin).toBe("https://affisell.com")
  })

  it("every accepted value resolves on the same origin, as a browser would", () => {
    for (const raw of [...OFFSITE, "/dashboard", "/fr/marketplace?q=a#x", "https://affisell.com/dashboard/supplier"]) {
      const out = sanitizeInternalCallbackUrl(raw)
      if (out !== null) expect(new URL(out, "https://affisell.com").origin, raw).toBe("https://affisell.com")
    }
  })

  it("keeps legitimate internal paths (query kept, fragment dropped)", () => {
    expect(sanitizeInternalCallbackUrl("/dashboard/affiliate")).toBe("/dashboard/affiliate")
    expect(sanitizeInternalCallbackUrl("/fr/marketplace?q=robe#top")).toBe("/fr/marketplace?q=robe")
    expect(sanitizeInternalCallbackUrl("https://affisell.com/dashboard")).toBe("/dashboard")
  })
})

vi.mock("@/auth", () => ({ auth: vi.fn(async () => ({ user: { id: "u1", role: "AFFILIATE" } })) }))
vi.mock("@/lib/legal/acceptance", () => ({
  findFirstMissingDocumentSlug: vi.fn(async () => null),
  collectAcceptedCurrentVersionIds: vi.fn(async () => ["v1"]),
  computeUserLegalGateHash: vi.fn(async () => "h"),
}))
vi.mock("@/lib/legal/legal-gate-cookie", () => ({ setLegalOkCookie: vi.fn() }))

describe("/api/legal/gate-sync — returnTo stays on Affisell", () => {
  it("returnTo=//evil.com → redirected to an internal page, never off-site", async () => {
    const mod = await import("@/app/api/legal/gate-sync/route")
    const res = await mod.GET(new Request("https://affisell.com/api/legal/gate-sync?returnTo=//evil.com") as never)
    const loc = res.headers.get("location") ?? ""
    expect(new URL(loc, "https://affisell.com").origin).toBe("https://affisell.com")
    const ok = await mod.GET(new Request("https://affisell.com/api/legal/gate-sync?returnTo=/dashboard/affiliate") as never)
    expect(new URL(ok.headers.get("location") ?? "").pathname).toBe("/dashboard/affiliate")
  })

  it("the route sanitises returnTo with the shared function", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync(new URL("../../app/api/legal/gate-sync/route.ts", import.meta.url), "utf8")
    expect(src).toMatch(/sanitizeInternalCallbackUrl\(url\.searchParams\.get\("returnTo"\)\)/)
  })
})
