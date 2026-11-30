/**
 * Wakes the database after a deployment, before visitors hit a cold compute (2026-11-30, 17:57: the first request of a
 * fresh production deployment found Neon unreachable and the home page served empty blocks).
 *
 * STRICTLY READ-ONLY: the only statement ever sent is `SELECT 1` (`runProbe` is injected so this file stays pure and
 * testable; the route passes a Prisma `$queryRaw\`SELECT 1\``). No table is read, nothing is written, no setting changes.
 *
 * BOUNDED: `attempts` tries (default 4), each cut at `attemptTimeoutMs` (default 5 s), separated by an increasing
 * pause (1 s, 2 s, 4 s), so a call never lasts more than ≈ 27 s — under the route's 30 s `maxDuration`. A timed-out
 * attempt is abandoned, not cancelled (Prisma exposes no abort): the result says so honestly.
 *
 * Never throws: the caller (a post-deploy GitHub Actions step) only reads the JSON. A failed wake-up blocks nothing —
 * the deployment is already live, and the last-good cache (lib/cache/last-good.ts) covers the visitors who come first.
 */

export type WarmAttempt = { attempt: number; ok: boolean; ms: number; error?: string }
export type WarmResult = { ok: boolean; attempts: WarmAttempt[]; totalMs: number }

export type WarmOptions = {
  runProbe: () => Promise<unknown>
  attempts?: number
  attemptTimeoutMs?: number
  /** Pause before attempt n+1 (n ≥ 1). */
  backoffMs?: (n: number) => number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  onAttempt?: (a: WarmAttempt) => void
}

class WarmTimeoutError extends Error {
  constructor() {
    super("timeout")
    this.name = "WarmTimeoutError"
  }
}

/** `error.name` + a Prisma code only — never a message (it can embed a host name or query text). */
export function describeWarmError(error: unknown): string {
  try {
    const name = error instanceof Error ? error.name : typeof error
    const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined
    const safeCode = typeof code === "string" && /^P\d{4}$/.test(code) ? `:${code}` : ""
    return `${String(name).slice(0, 60)}${safeCode}`
  } catch {
    return "unknown"
  }
}

export async function warmDatabase(options: WarmOptions): Promise<WarmResult> {
  const attempts = Math.min(Math.max(Math.trunc(options.attempts ?? 4), 1), 6)
  const timeoutMs = Math.min(Math.max(options.attemptTimeoutMs ?? 5_000, 100), 10_000)
  const backoff = options.backoffMs ?? ((n: number) => Math.min(1_000 * 2 ** (n - 1), 4_000))
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = options.now ?? Date.now

  const started = now()
  const log: WarmAttempt[] = []
  for (let n = 1; n <= attempts; n++) {
    const t0 = now()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        options.runProbe(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new WarmTimeoutError()), timeoutMs)
        }),
      ])
      const a = { attempt: n, ok: true, ms: now() - t0 }
      log.push(a)
      options.onAttempt?.(a)
      return { ok: true, attempts: log, totalMs: now() - started }
    } catch (error) {
      const a = { attempt: n, ok: false, ms: now() - t0, error: describeWarmError(error) }
      log.push(a)
      options.onAttempt?.(a)
    } finally {
      if (timer) clearTimeout(timer)
    }
    if (n < attempts) await sleep(backoff(n))
  }
  return { ok: false, attempts: log, totalMs: now() - started }
}
