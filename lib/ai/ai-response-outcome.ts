/**
 * What a paid-AI response means for the shopper — one reading shared by every photo-search entry point (agent, header
 * camera). Pure: status + body + `Retry-After`, no I/O.
 *
 * Contract with the server routes (session B, #53 — `rateLimitResponse` / `rateLimitResponseAsync`):
 *   429 `{ error: "rate_limit", retry_after_sec }` (+ `Retry-After`)  → rate_limited, retry after N s
 * Proposed, not yet emitted by any route (documented in docs/security/ai-endpoints-frontend-map.md):
 *   503 `{ error: "ai_budget_exhausted" }`                            → budget_exhausted (daily AI budget reached)
 *   any 4xx/5xx with `{ signInRaisesLimit: true }`                   → the UI may invite to sign in
 * Platform errors: 413 (Vercel caps a request body at 4.5 MB) → too_large; 400 → invalid; anything else → unavailable.
 */

export type AiOutcome =
  | { kind: "ok" }
  | { kind: "rate_limited"; retryAfterSec: number; signInRaisesLimit: boolean }
  | { kind: "budget_exhausted"; signInRaisesLimit: boolean }
  | { kind: "too_large" }
  | { kind: "invalid" }
  | { kind: "unavailable" }

const DEFAULT_RETRY_SEC = 60

function clampRetry(n: unknown): number | null {
  const v = typeof n === "string" ? Number(n) : n
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return null
  return Math.min(3600, Math.max(1, Math.ceil(v)))
}

export function interpretAiResponse(status: number, body: unknown, retryAfterHeader?: string | null): AiOutcome {
  const o = body && typeof body === "object" ? (body as Record<string, unknown>) : {}
  const signIn = o.signInRaisesLimit === true
  if (status >= 200 && status < 300) return { kind: "ok" }
  if (status === 429) {
    const retry = clampRetry(o.retry_after_sec) ?? clampRetry(retryAfterHeader) ?? DEFAULT_RETRY_SEC
    return { kind: "rate_limited", retryAfterSec: retry, signInRaisesLimit: signIn }
  }
  if (o.error === "ai_budget_exhausted") return { kind: "budget_exhausted", signInRaisesLimit: signIn }
  if (status === 413) return { kind: "too_large" }
  if (status === 400) return { kind: "invalid" }
  return { kind: "unavailable" }
}

/** Short French messages for the agent (its UI is French-only); every one offers the text search as a way out. */
export function aiOutcomeMessageFr(outcome: AiOutcome): string | null {
  switch (outcome.kind) {
    case "ok":
      return null
    case "rate_limited": {
      const wait = outcome.retryAfterSec < 90 ? `${outcome.retryAfterSec} s` : `${Math.ceil(outcome.retryAfterSec / 60)} min`
      return `Beaucoup de recherches par photo en peu de temps : réessayez dans ${wait}. En attendant, décrivez le produit en quelques mots, la recherche texte reste disponible.`
    }
    case "budget_exhausted":
      return "La recherche par photo fait une pause pour aujourd'hui. Décrivez le produit en quelques mots : la recherche texte trouve les mêmes produits."
    case "too_large":
      return "Cette photo est trop lourde. Essayez une autre photo, ou décrivez le produit en quelques mots."
    case "invalid":
      return "Cette image n'a pas pu être lue. Essayez une autre photo (JPG, PNG ou WebP)."
    case "unavailable":
      return "L'analyse de la photo est indisponible pour le moment. Décrivez le produit en quelques mots : la recherche texte fonctionne."
  }
}
