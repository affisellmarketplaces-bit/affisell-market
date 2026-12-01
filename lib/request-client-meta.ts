import { trustedClientIp } from "@/lib/security/trusted-client-ip"

/**
 * Client IP (proxy-aware) — CGU acceptance proof, logs, try-on quota.
 * Behind Cloudflare the first x-forwarded-for entry Vercel sees is the Cloudflare EDGE, not the visitor: CGU proofs
 * recorded an edge address and every visitor of a PoP shared one anonymous try-on. Same rule as the firewall now
 * (`trustedClientIp`): cf-connecting-ip only when the request really comes from a Cloudflare edge.
 */
export function clientIpFromRequest(req: Request): string {
  const h = req.headers
  if (!h.get("x-real-ip")?.trim() && !h.get("x-forwarded-for")?.trim()) return "unknown"
  return trustedClientIp(h)
}

export function userAgentFromRequest(req: Request): string {
  return req.headers.get("user-agent")?.trim().slice(0, 512) || "unknown"
}
