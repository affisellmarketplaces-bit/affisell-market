import type { NextRequest } from "next/server"
import { describe, expect, it } from "vitest"

import { HumanoidShield } from "@/lib/security/humanoid-shield"
import { isCloudflareEdgeIp, trustedClientIp } from "@/lib/security/trusted-client-ip"

/**
 * Security regression (2026-12-01): the shield believed `cf-connecting-ip` / `true-client-ip` whatever the request
 * path. On the direct Vercel origin (*.vercel.app, previews) the client sets them: rate-limit evasion, and a ban of ANY
 * chosen IP (honeypot hit with the victim's IP), shared with affisell.com through Redis.
 */
const h = (o: Record<string, string>) => new Headers(o)

describe("isCloudflareEdgeIp (published ranges, 2026-12-01)", () => {
  it("recognises Cloudflare v4 / v6 edges and nothing else", () => {
    for (const ip of ["173.245.48.1", "104.16.0.1", "172.71.127.104", "162.159.255.255", "2606:4700::6810:1", "2a06:98c7::1", "::ffff:104.16.0.1"])
      expect(isCloudflareEdgeIp(ip), ip).toBe(true)
    for (const ip of ["203.0.113.7", "76.76.21.21", "172.72.0.1", "2001:db8::1", "2a06:98c8::1", "not-an-ip", "", "1.2.3.4.5"])
      expect(isCloudflareEdgeIp(ip), ip).toBe(false)
  })
})

describe("trustedClientIp", () => {
  it("through Cloudflare (peer is a Cloudflare edge): the visitor IP Cloudflare wrote", () => {
    expect(trustedClientIp(h({ "x-real-ip": "172.71.127.104", "cf-connecting-ip": "203.0.113.44" }))).toBe("203.0.113.44")
  })

  it("direct origin: a forged cf-connecting-ip / true-client-ip is ignored, the peer Vercel saw is used", () => {
    expect(
      trustedClientIp(h({ "x-real-ip": "198.51.100.9", "cf-connecting-ip": "203.0.113.44", "true-client-ip": "192.0.2.1" })),
    ).toBe("198.51.100.9")
    expect(trustedClientIp(h({ "x-forwarded-for": "198.51.100.9", "cf-connecting-ip": "203.0.113.44" }))).toBe("198.51.100.9")
  })

  it("no peer information (local dev): loopback, never a client header", () => {
    expect(trustedClientIp(h({ "cf-connecting-ip": "203.0.113.44" }))).toBe("127.0.0.1")
  })
})

describe("the shield cannot be turned against someone else's IP from the direct origin", () => {
  const req = (path: string, headers: Record<string, string>) =>
    ({
      headers: new Headers({ "user-agent": "Mozilla/5.0 Chrome/120", ...headers }),
      nextUrl: new URL(`https://affisell-market.vercel.app${path}`),
      cookies: { get: () => undefined },
    }) as unknown as NextRequest

  it("21 requests to an admin-sensitive path with a forged victim IP ban the attacker's real peer, never the victim", () => {
    const victim = "203.0.113.200"
    const attacker = "198.51.100.66"
    HumanoidShield.unbanIp(victim)
    HumanoidShield.unbanIp(attacker)
    for (let i = 0; i < 22; i++) HumanoidShield.analyze(req("/api/supplier/products", { "x-real-ip": attacker, "cf-connecting-ip": victim }))
    const banned = HumanoidShield.getActiveBans().map((b) => b.ip)
    expect(banned).not.toContain(victim)
    expect(banned).toContain(attacker)
    HumanoidShield.unbanIp(attacker)
  })
})

describe("clientIpFromRequest — same rule as the firewall (CGU proof, try-on quota, logs)", () => {
  it("behind Cloudflare: the visitor, not the edge — two visitors of one PoP no longer share an anonymous try-on", async () => {
    const { clientIpFromRequest } = await import("@/lib/request-client-meta")
    const { clientIpFromRequest: fromLogger } = await import("@/lib/logger")
    const req = (h: Record<string, string>) => new Request("https://affisell.test/api/try-on", { headers: h })
    const a = req({ "x-forwarded-for": "172.71.127.104", "x-real-ip": "172.71.127.104", "cf-connecting-ip": "203.0.113.5" })
    const b = req({ "x-forwarded-for": "172.71.127.104", "x-real-ip": "172.71.127.104", "cf-connecting-ip": "203.0.113.6" })
    expect(clientIpFromRequest(a)).toBe("203.0.113.5")
    expect(clientIpFromRequest(b)).toBe("203.0.113.6")
    expect(fromLogger(a)).toBe("203.0.113.5")
  })

  it("direct origin: a forged cf-connecting-ip is ignored; no header at all stays 'unknown'", async () => {
    const { clientIpFromRequest } = await import("@/lib/request-client-meta")
    const req = (h: Record<string, string>) => new Request("https://affisell.test/x", { headers: h })
    expect(clientIpFromRequest(req({ "x-real-ip": "198.51.100.9", "cf-connecting-ip": "203.0.113.5" }))).toBe("198.51.100.9")
    expect(clientIpFromRequest(req({}))).toBe("unknown")
  })
})
