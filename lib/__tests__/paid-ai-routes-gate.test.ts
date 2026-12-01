import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Security regression (2026-12-01): three routes that call a PAID model (Groq, Hugging Face) were open to anyone and
 * had no public caller — every anonymous request was billed to Affisell. They now use guardSupplierAiRoute (supplier or
 * admin session + per-user rate limit). Two public features backed by Groq (agent vision, home merchandising) get a
 * per-visitor rate limit.
 * Invariant: any app/api route that calls a paid model must check a session, a cron secret or a rate limit.
 */
const st = vi.hoisted(() => ({ role: null as string | null, groq: 0, fetches: 0 }))
vi.mock("@/auth", () => ({ auth: vi.fn(async () => (st.role ? { user: { id: "u1", role: st.role } } : null)) }))
vi.mock("@/lib/ai/groq-client", () => ({
  groqChatText: vi.fn(async () => {
    st.groq += 1
    return "{}"
  }),
}))
vi.mock("@/lib/prisma", () => ({ prisma: { category: { findMany: vi.fn(async () => []), findUnique: vi.fn(async () => null) } } }))

beforeEach(() => {
  st.role = null
  st.groq = 0
  st.fetches = 0
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      st.fetches += 1
      return new Response("{}", { status: 500 })
    }),
  )
})

const post = (path: string, body: unknown) =>
  new Request(`https://affisell.test${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

const ROUTES = [
  { path: "/api/ai/fill-specs", load: () => import("@/app/api/ai/fill-specs/route"), body: { productName: "Robe", categoryId: "c" } },
  { path: "/api/ai/suggest-specs", load: () => import("@/app/api/ai/suggest-specs/route"), body: { name: "Robe", categoryId: "c" } },
  { path: "/api/inpaint", load: () => import("@/app/api/inpaint/route"), body: { image: "data:image/png;base64,AA", mask: "data:image/png;base64,AA" } },
]

describe.each(ROUTES)("$path — paid model, supplier or admin only", ({ path, load, body }) => {
  it("anonymous or a buyer → 403, no model is called", async () => {
    const { POST } = await load()
    for (const role of [null, "CUSTOMER", "AFFILIATE"]) {
      st.role = role
      const res = await POST(post(path, body) as never)
      expect(res.status, String(role)).toBe(403)
    }
    expect(st.groq).toBe(0)
    expect(st.fetches).toBe(0)
  })

  it("a supplier passes the gate (the handler then runs as before)", async () => {
    const { POST } = await load()
    st.role = "SUPPLIER"
    const res = await POST(post(path, body) as never)
    expect(res.status).not.toBe(403)
  })
})

describe("rateLimitClientKey — one bucket per visitor, not per Cloudflare edge", () => {
  it("behind Cloudflare the visitor IP is the key; on the direct origin a forged header is ignored", async () => {
    const { rateLimitClientKey } = await import("@/lib/api-rate-limit")
    const req = (h: Record<string, string>) => new Request("https://affisell.test/x", { headers: h })
    expect(rateLimitClientKey(req({ "x-forwarded-for": "172.71.127.104", "cf-connecting-ip": "203.0.113.5" }))).toBe("ip:203.0.113.5")
    expect(rateLimitClientKey(req({ "x-forwarded-for": "172.71.127.104", "cf-connecting-ip": "203.0.113.6" }))).toBe("ip:203.0.113.6")
    expect(rateLimitClientKey(req({ "x-real-ip": "198.51.100.9", "cf-connecting-ip": "203.0.113.5" }))).toBe("ip:198.51.100.9")
    expect(rateLimitClientKey(req({}))).toBe("ip:unknown")
    expect(rateLimitClientKey(req({ "x-real-ip": "198.51.100.9" }), "u1")).toBe("user:u1")
  })
})

describe("INVARIANT — no paid-model route without a gate", () => {
  it("every app/api route calling Groq / Hugging Face / OpenAI / Replicate checks a session, a secret or a rate limit", () => {
    const root = join(__dirname, "..", "..", "app", "api")
    const files: string[] = []
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e)
        if (statSync(p).isDirectory()) walk(p)
        else if (e === "route.ts") files.push(p)
      }
    }
    walk(root)
    const PAID = /groqChatText|HUGGINGFACE_API_KEY|HF_TOKEN|api\.openai\.com|new OpenAI\(|replicate\.run|REPLICATE_API_TOKEN/
    const GATE = /auth\(\)|require\w*(Session|Api|Auth)\(|guard\w*(Route|Session)\(|authorize\w*\(|rateLimit\w*\(|enforce\w*RateLimit\(|CRON_SECRET/
    const open = files.filter((f) => {
      const src = readFileSync(f, "utf8")
      return PAID.test(src) && !GATE.test(src)
    })
    expect(open.map((f) => f.slice(f.indexOf("app/api")))).toEqual([])
  })
})
