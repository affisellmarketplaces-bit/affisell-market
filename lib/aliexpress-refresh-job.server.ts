import "server-only"

import { forceRefreshAndPersistAliExpressTokens, isTransientAliExpressFailure } from "@/lib/aliexpress-oauth"
import { AliExpressApiError } from "@/lib/aliexpress-open-api"
import { alertAdminsAliExpressSession } from "@/lib/aliexpress-session-alert.server"
import { isRevokedAliExpressRefresh, storedRefreshIsExpired } from "@/lib/aliexpress-session-health"
import { loadAliExpressTokenState } from "@/lib/aliexpress-token-store"

/**
 * AliExpress refresh tokens live only 48h (refresh_expires_in = 172800) and each successful refresh renews them.
 * A healthy job therefore always sees ~48h left; alert only when a run was clearly missed (<12h left).
 */
const EXPIRING_SOON_MS = 12 * 60 * 60 * 1000

/** A token refreshed less than this long ago is left alone (multiple triggers run — never rotate twice for nothing). */
const FRESH_ACCESS_WINDOW_MS = 21 * 60 * 60 * 1000

/**
 * Shared by every refresh trigger (GitHub Actions every 3h, Vercel cron, manual): refresh, verify it was
 * persisted, and alert BEFORE the session dies. Idempotent — redundant triggers are safe and cheap.
 *
 * A DEAD session (stored refresh expiry past, or AliExpress rejecting the refresh token as invalid/expired) is answered
 * `reconnect_required` with HTTP 200 — nothing a retry can fix, so no 5x curl retry and no failed-job e-mail — and ONE
 * admin alert per week (lib/aliexpress-session-health.ts). Nothing is written to the credential; the first run after a
 * reconnection refreshes normally. `?force=1` always calls AliExpress.
 */
function reconnectRequired(label: string, reason: "refresh_expired" | "refresh_rejected", detail: Record<string, unknown>) {
  console.warn(label, { result: "reconnect_required", reason, ...detail })
  return {
    status: 200,
    body: { ok: false, reconnect_required: true, reason, reconnect_path: "/api/aliexpress/oauth/start", ...detail },
  }
}

export async function runAliExpressRefreshJob(
  label: string,
  opts?: { force?: boolean }
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    if (!opts?.force) {
      const state = await loadAliExpressTokenState()
      if (state.status === "ok" && storedRefreshIsExpired(state.tokens.refreshExpiresAt, Date.now())) {
        const refreshExpiredAt = state.tokens.refreshExpiresAt?.toISOString() ?? null
        await alertAdminsAliExpressSession("reconnect_required", `jeton expiré le ${refreshExpiredAt?.slice(0, 10)}`)
        return reconnectRequired(label, "refresh_expired", { refresh_expired_at: refreshExpiredAt })
      }
      if (
        state.status === "ok" &&
        state.tokens.accessExpiresAt &&
        state.tokens.accessExpiresAt.getTime() - Date.now() > FRESH_ACCESS_WINDOW_MS &&
        (!state.tokens.refreshExpiresAt || state.tokens.refreshExpiresAt.getTime() - Date.now() > EXPIRING_SOON_MS)
      ) {
        console.log(label, { result: "skipped_fresh" })
        return {
          status: 200,
          body: {
            ok: true,
            skipped: "fresh",
            access_expires_at: state.tokens.accessExpiresAt.toISOString(),
            refresh_expires_at: state.tokens.refreshExpiresAt?.toISOString() ?? null,
          },
        }
      }
    }

    const result = await forceRefreshAndPersistAliExpressTokens()
    console.log(label, { result: "ok", expiresIn: result.expiresIn, persisted: result.persisted })

    if (!result.persisted) {
      await alertAdminsAliExpressSession("not_persisted")
      return { status: 500, body: { ok: false, error: "tokens refreshed but not persisted", persisted: false } }
    }

    if (result.refreshExpiresAt && new Date(result.refreshExpiresAt).getTime() - Date.now() < EXPIRING_SOON_MS) {
      await alertAdminsAliExpressSession("expiring", `expire le ${result.refreshExpiresAt.slice(0, 10)}`)
    }

    return {
      status: 200,
      body: {
        ok: true,
        expires_in: result.expiresIn,
        access_expires_at: result.accessExpiresAt,
        refresh_expires_at: result.refreshExpiresAt,
        persisted: true,
      },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (!isTransientAliExpressFailure(err) && isRevokedAliExpressRefresh(err)) {
      await alertAdminsAliExpressSession("reconnect_required", message)
      return reconnectRequired(label, "refresh_rejected", { error: message.slice(0, 200) })
    }
    console.error(label, { result: "error", message })
    // A blip (network, DB) is retried by the next run; only a genuinely rejected session needs a human.
    if (!isTransientAliExpressFailure(err)) await alertAdminsAliExpressSession("refresh_failed", message)
    return { status: err instanceof AliExpressApiError ? 502 : 500, body: { ok: false, error: message } }
  }
}
