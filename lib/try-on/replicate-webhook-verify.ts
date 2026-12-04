/**
 * Replicate webhook authentication (Standard Webhooks) — security fix 2026-12-01.
 *
 * Before: `/api/try-on/webhook` only checked that ONE of `webhook-id` / `x-replicate-signature` / `authorization` was
 * PRESENT, and nothing at all without `REPLICATE_WEBHOOK_SECRET`. Anyone knowing a prediction id (every user knows the
 * id of their own try-on) could POST `{ id, status: "succeeded", output: "<any URL>" }`: the server then fetched that
 * URL with no host or size limit (SSRF, memory) and re-hosted whatever it returned on Affisell's Blob storage as a
 * "try-on result" — or marked someone's job failed.
 *
 * Now: HMAC-SHA256 over `${webhook-id}.${webhook-timestamp}.${rawBody}` with the base64 key behind `whsec_`, any of the
 * space-separated `v1,<sig>` values may match (secret rotation), constant-time compare, ±5 min timestamp window
 * (replay). The output URL must be https on a Replicate delivery host. Nothing is lost when a delivery is refused:
 * the buyer's page polls `GET /api/try-on?jobId=`, which reads the prediction from Replicate's API itself.
 */
import { createHmac, timingSafeEqual } from "node:crypto"

export const WEBHOOK_TOLERANCE_SEC = 300

export type WebhookVerdict =
  | { ok: true; webhookId: string }
  | { ok: false; reason: "no_secret" | "bad_secret" | "missing_headers" | "bad_timestamp" | "stale" | "bad_signature" }

export function verifyStandardWebhook(input: {
  secret: string | undefined
  webhookId: string | null
  timestamp: string | null
  signatureHeader: string | null
  rawBody: string
  nowSec?: number
  toleranceSec?: number
}): WebhookVerdict {
  const secret = input.secret?.trim()
  if (!secret) return { ok: false, reason: "no_secret" }
  const b64 = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret
  const key = Buffer.from(b64, "base64")
  if (key.length < 16) return { ok: false, reason: "bad_secret" }

  const id = input.webhookId?.trim()
  const ts = input.timestamp?.trim()
  const header = input.signatureHeader?.trim()
  if (!id || !ts || !header) return { ok: false, reason: "missing_headers" }
  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: "bad_timestamp" }
  const now = input.nowSec ?? Math.floor(Date.now() / 1000)
  if (Math.abs(now - Number(ts)) > (input.toleranceSec ?? WEBHOOK_TOLERANCE_SEC)) return { ok: false, reason: "stale" }

  const expected = createHmac("sha256", key).update(`${id}.${ts}.${input.rawBody}`).digest()
  for (const part of header.split(" ")) {
    const [version, sig] = part.split(",", 2)
    if (version !== "v1" || !sig) continue
    const given = Buffer.from(sig, "base64")
    if (given.length === expected.length && timingSafeEqual(given, expected)) return { ok: true, webhookId: id }
  }
  return { ok: false, reason: "bad_signature" }
}

/** Replicate serves prediction files from replicate.delivery. `TRY_ON_OUTPUT_HOSTS` (comma list) adds hosts. */
export function isAllowedTryOnOutputUrl(raw: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false
  const host = url.hostname.toLowerCase()
  const extra = (env.TRY_ON_OUTPUT_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean)
  return [ "replicate.delivery", ...extra ].some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
}
