/**
 * SEC-04 — bind the AliExpress OAuth callback to the admin who started it.
 *
 * Before: `/api/aliexpress/oauth/start` and `/callback` were public, and the callback exchanged ANY code and stored the
 * resulting tokens as the platform's AliExpress (DropForge / DS) session. Anyone could therefore complete the flow
 * with THEIR AliExpress account and replace the platform session — catalogue data from their account, and every
 * auto-purchase (with the buyer's name, address and phone) placed through it. A logged-in admin could also be made to
 * open `/callback?code=<attacker code>` (login CSRF) with the same result.
 *
 * Now: `start` requires an admin session and sets a short-lived signed cookie carrying a random `state`, also sent to
 * AliExpress in the authorize URL. `callback` persists nothing unless the cookie is present, correctly signed, not
 * expired, issued to the admin who is signed in now, and — when AliExpress echoes `state` — equal to it.
 *
 * Pure (crypto only): the secret and the clock are passed in.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

export const AE_OAUTH_STATE_COOKIE = "affisell_ae_oauth_state"
export const AE_OAUTH_STATE_TTL_MS = 15 * 60_000

type StatePayload = { s: string; u: string; e: number }

function b64url(buf: Buffer): string {
  return buf.toString("base64url")
}

function sign(body: string, secret: string): string {
  return b64url(createHmac("sha256", secret).update(`ae-oauth-state:${body}`).digest())
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/** New state for `adminUserId`: the value to put in the authorize URL and the cookie that proves it. */
export function issueAeOAuthState(
  adminUserId: string,
  secret: string,
  nowMs: number = Date.now(),
): { state: string; cookieValue: string; expiresAtMs: number } {
  if (!secret) throw new Error("ae_oauth_state_secret_missing")
  const state = b64url(randomBytes(24))
  const payload: StatePayload = { s: state, u: adminUserId, e: nowMs + AE_OAUTH_STATE_TTL_MS }
  const body = b64url(Buffer.from(JSON.stringify(payload)))
  return { state, cookieValue: `${body}.${sign(body, secret)}`, expiresAtMs: payload.e }
}

export type AeOAuthStateVerdict =
  | { ok: true; stateEchoed: boolean }
  | {
      ok: false
      reason:
        | "no_secret"
        | "no_cookie"
        | "bad_cookie"
        | "bad_signature"
        | "expired"
        | "other_admin"
        | "state_mismatch"
    }

/**
 * Decides whether a callback may exchange and persist its code. `returnedState` is the `state` query parameter
 * (null when AliExpress does not echo it — then the signed cookie of the same signed-in admin is the binding).
 */
export function verifyAeOAuthState(input: {
  cookieValue: string | null | undefined
  returnedState: string | null | undefined
  currentAdminUserId: string
  secret: string
  nowMs?: number
}): AeOAuthStateVerdict {
  if (!input.secret) return { ok: false, reason: "no_secret" }
  const raw = input.cookieValue?.trim()
  if (!raw) return { ok: false, reason: "no_cookie" }
  const dot = raw.lastIndexOf(".")
  if (dot <= 0) return { ok: false, reason: "bad_cookie" }
  const body = raw.slice(0, dot)
  if (!safeEqual(raw.slice(dot + 1), sign(body, input.secret))) return { ok: false, reason: "bad_signature" }
  let payload: StatePayload
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as StatePayload
  } catch {
    return { ok: false, reason: "bad_cookie" }
  }
  if (typeof payload?.s !== "string" || typeof payload.u !== "string" || typeof payload.e !== "number") {
    return { ok: false, reason: "bad_cookie" }
  }
  if ((input.nowMs ?? Date.now()) > payload.e) return { ok: false, reason: "expired" }
  if (payload.u !== input.currentAdminUserId) return { ok: false, reason: "other_admin" }
  const returned = input.returnedState?.trim()
  if (returned && !safeEqual(returned, payload.s)) return { ok: false, reason: "state_mismatch" }
  return { ok: true, stateEchoed: Boolean(returned) }
}

/** The signing secret: the auth secret already required in production. Empty string = refuse everything. */
export function aeOAuthStateSecret(env: Record<string, string | undefined> = process.env): string {
  return env.AUTH_SECRET?.trim() || env.NEXTAUTH_SECRET?.trim() || ""
}
