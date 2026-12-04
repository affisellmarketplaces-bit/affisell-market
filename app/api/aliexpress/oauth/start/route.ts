import { NextResponse } from "next/server"

import { requireAdminSession } from "@/lib/admin/require-admin-session"
import { readAliExpressConfig } from "@/lib/aliexpress-config"
import {
  AE_OAUTH_STATE_COOKIE,
  AE_OAUTH_STATE_TTL_MS,
  aeOAuthStateSecret,
  issueAeOAuthState,
} from "@/lib/aliexpress-oauth-state"
import {
  buildAliExpressAuthorizeUrl,
  resolveAliExpressOAuthRedirectUri,
} from "@/lib/aliexpress-oauth-token-exchange"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * GET /api/aliexpress/oauth/start — ADMIN ONLY (SEC-04).
 * Redirects to AliExpress Open Platform authorize (DropForge / DS OAuth) with a `state` bound to this admin by a
 * signed, short-lived cookie; the callback persists nothing without it. ?format=json → { authorizeUrl, redirectUri }
 */
export async function GET(req: Request) {
  const gate = await requireAdminSession()
  if (!gate.ok) {
    return NextResponse.json({ ok: false, error: gate.error }, { status: gate.status })
  }

  const config = readAliExpressConfig()
  const redirectUri = resolveAliExpressOAuthRedirectUri()

  if (!config.appKey) {
    return NextResponse.json(
      {
        ok: false,
        error: "ALIEXPRESS_APP_KEY missing on server",
        redirect_uri: redirectUri,
      },
      { status: 503 }
    )
  }

  const secret = aeOAuthStateSecret()
  if (!secret) {
    return NextResponse.json({ ok: false, error: "AUTH_SECRET missing on server" }, { status: 503 })
  }

  const { state, cookieValue } = issueAeOAuthState(gate.session.user!.id!, secret)
  const authorizeUrl = buildAliExpressAuthorizeUrl(config.appKey, redirectUri, state)
  const url = new URL(req.url)
  const res =
    url.searchParams.get("format") === "json"
      ? NextResponse.json({ ok: true, authorizeUrl, redirectUri, appKey: config.appKey })
      : NextResponse.redirect(authorizeUrl)

  res.cookies.set(AE_OAUTH_STATE_COOKIE, cookieValue, {
    httpOnly: true,
    secure: url.protocol === "https:",
    // Lax: sent on the top-level GET redirect back from AliExpress, never on cross-site sub-requests.
    sameSite: "lax",
    path: "/api/aliexpress/oauth",
    maxAge: Math.floor(AE_OAUTH_STATE_TTL_MS / 1000),
  })
  res.headers.set("Cache-Control", "no-store")
  return res
}
