/**
 * Which client IP may the bot shield believe? Pure, edge-safe.
 *
 * affisell.com is proxied by Cloudflare, which REWRITES `cf-connecting-ip` with the real visitor IP. But the Vercel
 * origin is also reachable directly (`*.vercel.app`, preview domains): there, `cf-connecting-ip` / `true-client-ip`
 * are whatever the client sent. Trusting them let anyone (a) rotate a fake IP per request to escape the rate limit and
 * (b) put ANOTHER person's IP in the header, hit a honeypot path, and get that person banned — the ban is shared through
 * Redis, so the victim is then blocked on affisell.com too.
 *
 * Rule: the peer is the address Vercel itself saw (`x-real-ip`, else the first `x-forwarded-for` entry — both set by
 * Vercel, not by the client). `cf-connecting-ip` is used only when that peer is a Cloudflare edge address, i.e. the
 * request really came through Cloudflare. `true-client-ip` is never used.
 * Ranges: https://www.cloudflare.com/ips-v4 and /ips-v6 (checked 2026-12-01).
 */
export const CLOUDFLARE_IPV4 = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18",
  "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
] as const
export const CLOUDFLARE_IPV6 = [
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
] as const

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return null
  const parts = m.slice(1).map(Number)
  if (parts.some((p) => p > 255)) return null
  return ((parts[0]! << 24) >>> 0) + (parts[1]! << 16) + (parts[2]! << 8) + parts[3]!
}

/** 128-bit IPv6 as a BigInt (handles `::`), or null. */
function ipv6ToBigInt(ip: string): bigint | null {
  if (!/^[0-9a-f:]+$/i.test(ip) || (ip.match(/::/g) ?? []).length > 1) return null
  const [head, tail] = ip.includes("::") ? ip.split("::") : [ip, null]
  const h = head ? head.split(":") : []
  const t = tail ? tail.split(":") : []
  const fill = tail === null ? 0 : 8 - h.length - t.length
  if (fill < 0 || (tail === null && h.length !== 8)) return null
  const groups = [...h, ...Array(fill).fill("0"), ...t]
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null
  return groups.reduce((acc, g) => (acc << BigInt(16)) + BigInt(parseInt(g, 16)), BigInt(0))
}

function inCidr4(ip: number, cidr: string): boolean {
  const [base, bits] = cidr.split("/")
  const b = ipv4ToInt(base!)
  const n = Number(bits)
  if (b == null) return false
  const mask = n === 0 ? 0 : (~0 << (32 - n)) >>> 0
  return ((ip & mask) >>> 0) === ((b & mask) >>> 0)
}

function inCidr6(ip: bigint, cidr: string): boolean {
  const [base, bits] = cidr.split("/")
  const b = ipv6ToBigInt(base!)
  if (b == null) return false
  const shift = BigInt(128) - BigInt(Number(bits))
  return ip >> shift === b >> shift
}

export function isCloudflareEdgeIp(raw: string | null | undefined): boolean {
  const ip = (raw ?? "").trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, "")
  const v4 = ipv4ToInt(ip)
  if (v4 != null) return CLOUDFLARE_IPV4.some((c) => inCidr4(v4, c))
  const v6 = ipv6ToBigInt(ip)
  return v6 != null && CLOUDFLARE_IPV6.some((c) => inCidr6(v6, c))
}

type HeaderReader = { get(name: string): string | null }

/** The client IP the shield may act on (rate limit, ban). Never a value the client can choose on the direct origin. */
export function trustedClientIp(headers: HeaderReader): string {
  const peer =
    headers.get("x-real-ip")?.trim() || headers.get("x-forwarded-for")?.split(",")[0]?.trim() || ""
  if (peer && isCloudflareEdgeIp(peer)) {
    const cf = headers.get("cf-connecting-ip")?.trim()
    if (cf) return cf
  }
  return peer || "127.0.0.1"
}
