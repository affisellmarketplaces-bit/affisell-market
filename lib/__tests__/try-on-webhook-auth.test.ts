import { createHmac } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

import { isAllowedTryOnOutputUrl, verifyStandardWebhook } from "@/lib/try-on/replicate-webhook-verify"

/**
 * Security regression (2026-12-01): /api/try-on/webhook only checked that a header was PRESENT. Anyone knowing a
 * prediction id (a buyer knows their own) could finish a job with any output URL: the server fetched it (no host or
 * size limit) and re-hosted it on Affisell's Blob storage.
 */
const KEY = Buffer.from("0123456789abcdef0123456789abcdef")
const SECRET = `whsec_${KEY.toString("base64")}`
const sign = (id: string, ts: number, body: string, key = KEY) =>
  `v1,${createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64")}`
const now = () => Math.floor(Date.now() / 1000)

describe("verifyStandardWebhook (Standard Webhooks, as used by Replicate)", () => {
  const body = '{"id":"p1","status":"succeeded"}'
  const base = { secret: SECRET, webhookId: "msg_1", rawBody: body }

  it("accepts a valid signature, also when it is one of several (secret rotation)", () => {
    const ts = now()
    expect(verifyStandardWebhook({ ...base, timestamp: String(ts), signatureHeader: sign("msg_1", ts, body) }).ok).toBe(true)
    const rotated = `${sign("msg_1", ts, body, Buffer.from("x".repeat(32)))} ${sign("msg_1", ts, body)}`
    expect(verifyStandardWebhook({ ...base, timestamp: String(ts), signatureHeader: rotated }).ok).toBe(true)
  })

  it.each([
    ["header present but not a signature (the old check passed this)", { signatureHeader: "anything" }, "bad_signature"],
    ["body altered after signing", { rawBody: body.replace("succeeded", "failed") }, "bad_signature"],
    ["signed with another key", { signatureHeader: "SIG_OTHER_KEY" }, "bad_signature"],
    ["replay older than 5 min", { timestamp: "STALE" }, "stale"],
    ["missing timestamp", { timestamp: null }, "missing_headers"],
    ["no secret configured", { secret: undefined }, "no_secret"],
    ["secret too short / not base64", { secret: "whsec_abc" }, "bad_secret"],
  ])("refuses: %s", (_label, patch, reason) => {
    const ts = now()
    const input: Parameters<typeof verifyStandardWebhook>[0] = {
      ...base,
      timestamp: String(ts),
      signatureHeader: sign("msg_1", ts, body),
    }
    const p = { ...patch } as Record<string, unknown>
    if (p.timestamp === "STALE") {
      const old = ts - 301
      p.timestamp = String(old)
      p.signatureHeader = sign("msg_1", old, body)
    }
    if (p.signatureHeader === "SIG_OTHER_KEY") p.signatureHeader = sign("msg_1", ts, body, Buffer.from("y".repeat(32)))
    expect(verifyStandardWebhook({ ...input, ...p })).toEqual({ ok: false, reason })
  })
})

describe("isAllowedTryOnOutputUrl", () => {
  it.each([
    ["https://replicate.delivery/pbxt/abc/out.png", true],
    ["https://a1.replicate.delivery/x.webp", true],
    ["http://replicate.delivery/x.png", false],
    ["https://replicate.delivery.evil.com/x.png", false],
    ["https://evil.com/replicate.delivery/x.png", false],
    ["https://user@replicate.delivery/x.png", false],
    ["http://169.254.169.254/latest/meta-data", false],
    ["not a url", false],
  ])("%s → %s", (url, ok) => {
    expect(isAllowedTryOnOutputUrl(url, {} as NodeJS.ProcessEnv)).toBe(ok)
  })
})

// ------------------------------------------------------------------------------------------------ route-level
const st = vi.hoisted(() => ({ finalize: vi.fn(), job: { id: "job1", status: "PROCESSING", inputUrl: "u", createdAt: new Date() } }))
vi.mock("@/lib/prisma", () => ({ prisma: { tryOnJob: { findUnique: vi.fn(async () => st.job) } } }))
vi.mock("@/lib/try-on/try-on-service.server", () => ({ finalizeTryOnJobWithOutput: st.finalize }))
vi.mock("@/lib/try-on/image-processing.server", async (orig) => ({
  ...(await orig<typeof import("@/lib/try-on/image-processing.server")>()),
  deleteSelfieBlob: vi.fn(async () => undefined),
}))

beforeEach(() => {
  st.finalize.mockReset()
  process.env.REPLICATE_WEBHOOK_SECRET = SECRET
})

const deliver = async (body: object, headers: Record<string, string> = {}) => {
  const { POST } = await import("@/app/api/try-on/webhook/route")
  const raw = JSON.stringify(body)
  return POST(new Request("https://affisell.test/api/try-on/webhook", { method: "POST", body: raw, headers }))
}
const signed = (body: object) => {
  const ts = now()
  return { "webhook-id": "msg_9", "webhook-timestamp": String(ts), "webhook-signature": sign("msg_9", ts, JSON.stringify(body)) }
}

describe("POST /api/try-on/webhook", () => {
  const forged = { id: "p1", status: "succeeded", output: "https://evil.example/x.png" }

  it("the old bypass — any header + attacker URL — is refused and the job is untouched", async () => {
    const res = await deliver(forged, { "webhook-id": "x", authorization: "x" })
    expect(res.status).toBe(401)
    expect(st.finalize).not.toHaveBeenCalled()
  })

  it("no secret configured: nothing is processed (polling finishes the job), Replicate is told to stop retrying", async () => {
    delete process.env.REPLICATE_WEBHOOK_SECRET
    const res = await deliver(forged, { authorization: "x" })
    expect(res.status).toBe(202)
    expect(st.finalize).not.toHaveBeenCalled()
  })

  it("signed but the output is not on a Replicate host → job untouched (no fetch, no re-hosting)", async () => {
    const res = await deliver(forged, signed(forged))
    expect(res.status).toBe(202)
    expect(st.finalize).not.toHaveBeenCalled()
  })

  it("a genuine signed Replicate delivery still finishes the job", async () => {
    const ok = { id: "p1", status: "succeeded", output: "https://replicate.delivery/pbxt/a/out.png" }
    const res = await deliver(ok, signed(ok))
    expect(res.status).toBe(200)
    expect(st.finalize).toHaveBeenCalledWith(expect.objectContaining({ jobId: "job1", outputUrl: ok.output }))
  })
})

// ----------------------------------------------------------------------------------- fetch size cap (real server)
describe("fetchImageBytes — size cap", () => {
  let server: Server
  let base = ""
  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/big") {
        res.writeHead(200, { "content-type": "image/png" }) // no content-length: streamed
        const chunk = Buffer.alloc(64 * 1024)
        let sent = 0
        const pump = () => {
          while (sent < 2 * 1024 * 1024 && res.write(chunk)) sent += chunk.length
          if (sent < 2 * 1024 * 1024) res.once("drain", pump)
          else res.end()
        }
        pump()
        return
      }
      res.writeHead(200, { "content-type": "image/png", "content-length": "4" }).end("abcd")
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => new Promise<void>((r) => server.close(() => r())))

  it("refuses a body over the cap while streaming, keeps small images", async () => {
    const { fetchImageBytes } = await import("@/lib/try-on/image-processing.server")
    await expect(fetchImageBytes(`${base}/big`, 1024 * 1024)).rejects.toThrow(/too large/)
    expect((await fetchImageBytes(`${base}/small`, 1024 * 1024)).toString()).toBe("abcd")
  })
})
