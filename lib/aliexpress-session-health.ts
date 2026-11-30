/**
 * AliExpress session health — pure rules shared by the refresh job (lib/aliexpress-refresh-job.server.ts).
 *
 * A refresh token that AliExpress itself declares invalid or expired, or one whose stored expiry is past, can NOT be
 * repaired by retrying: only an admin reconnecting the account (OAuth, /api/aliexpress/oauth/start) brings the session
 * back. Production 27–30/11/2026: every run since at least 27/11 failed with "The specified refresh token is invalid or
 * expired" on all six signing variants; each run answered 502, so GitHub's `curl --retry 4` made 5 calls and the failed
 * job e-mailed the repo owner every 3 h, while the in-app admin alert repeated daily.
 *
 * Such a session is reported as `reconnect_required` (HTTP 200: nothing a retry can fix) instead of an error.
 * Nothing is written to the stored credential: the refresh mechanism stays in place and resumes by itself on the
 * first run after a reconnection, which stores new tokens with a new expiry.
 */

/** Past its stored refresh expiry by more than this → no call to AliExpress at all (clock-skew margin). */
export const REFRESH_EXPIRED_MARGIN_MS = 60 * 60 * 1000

/** AliExpress answers that mean "this refresh token will never work again" — never a network or gateway problem. */
const REVOKED_PATTERNS = [
  /refresh token is invalid or expired/i,
  /\binvalid refresh[_ ]token\b/i,
  /\brefresh[_ ]token (?:is )?invalid\b/i,
  /refresh[_ ]token[^.]{0,40}\b(?:has )?expired\b/i,
  /\binvalid_grant\b/i,
  /illegal[_ ]?refresh[_ ]?token/i,
  /no refresh_token available/i,
]

/**
 * True only for a permanent rejection of the refresh token. A transient failure (timeout, 5xx, DB outage) must be
 * excluded by the caller first (`isTransientAliExpressFailure`) — this function looks at the message only.
 */
export function isRevokedAliExpressRefresh(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : ""
  if (!message) return false
  return REVOKED_PATTERNS.some((re) => re.test(message))
}

/** The stored refresh token's own expiry is past (with margin) → a refresh call cannot succeed. Unknown expiry → false. */
export function storedRefreshIsExpired(refreshExpiresAt: Date | null | undefined, nowMs: number): boolean {
  if (!refreshExpiresAt) return false
  const t = refreshExpiresAt.getTime()
  if (!Number.isFinite(t)) return false
  return t + REFRESH_EXPIRED_MARGIN_MS < nowMs
}
