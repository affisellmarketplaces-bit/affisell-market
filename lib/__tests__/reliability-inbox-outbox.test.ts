import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { diagnoseReliability } from "@/lib/reliability/diagnose"
import { claimSql, completeSql, purgeDoneSql, sanitizeErrorCode } from "@/lib/reliability/inbox-sql"
import { claimDueSql, enqueueSql, markFailedSql } from "@/lib/reliability/outbox-sql"
import { autodsStageRank, sequenceVersion, shopifyResourceVersion, sourceVersionFor } from "@/lib/reliability/source-version"

/**
 * Pure parts of the durable inbox / outbox (prototype, 2026-12-02). The SQL itself is proven on a real PostgreSQL by
 * scripts/sql/test-inbox-outbox.ts (34 checks: concurrency, crashes, lease expiry, fencing, SKIP LOCKED, mutations).
 */
const MIGRATION = readFileSync("prisma/migrations/20261202090000_webhook_inbox_outbox/migration.sql", "utf8")

describe("source versions — per provider, never one universal timestamp", () => {
  it("Shopify updated_at: only with an explicit UTC offset; equal second = equal version", () => {
    expect(shopifyResourceVersion("2026-12-01T10:00:00-05:00")).toEqual({ kind: "timestamp_ms", value: String(Date.parse("2026-12-01T15:00:00Z")) })
    expect(shopifyResourceVersion("2026-12-01T15:00:00Z")).toEqual(shopifyResourceVersion("2026-12-01T10:00:00-05:00"))
    expect(shopifyResourceVersion("2026-12-01T10:00:00")).toBeNull() // no offset: never guess a timezone
    expect(shopifyResourceVersion("yesterday")).toBeNull()
    expect(shopifyResourceVersion(1733050000)).toBeNull()
  })

  it("AutoDS: stage rank; Stripe: none (event.created is not an ordering key); unknown provider: none", () => {
    expect(autodsStageRank("delivered")).toEqual({ kind: "rank", value: "3" })
    expect(autodsStageRank("FAILED")).toEqual({ kind: "rank", value: "1" })
    expect(autodsStageRank("")).toBeNull()
    expect(sourceVersionFor("stripe", "charge.refunded", { created: 1733050000 })).toBeNull()
    expect(sourceVersionFor("acme", "x", { updated_at: "2026-12-01T10:00:00Z" })).toBeNull()
    expect(sourceVersionFor("shopify", "app/uninstalled", { updated_at: "2026-12-01T10:00:00Z" })).toBeNull()
  })

  it("sequence: integers only, leading zeros normalised", () => {
    expect(sequenceVersion("00042")).toEqual({ kind: "sequence", value: "42" })
    expect(sequenceVersion("4.2")).toBeNull()
    expect(sequenceVersion(-1)).toBeNull()
  })
})

describe("error codes never carry personal data", () => {
  it.each([
    ["PartnerApiError", "PartnerApiError"],
    ["failed for jane@example.com", "error_redacted"],
    ["https://evil.example/x", "error_redacted"],
    ["order 1234567 failed", "error_redacted"],
    ["", "error_redacted"],
  ])("%s → %s", (raw, out) => expect(sanitizeErrorCode(raw)).toBe(out))
})

describe("SQL builders — bounds", () => {
  it("lease and batch sizes are clamped; purge never shorter than 3 days", () => {
    expect(claimSql({ provider: "p", eventKey: "e", leaseMs: 5 }).params[2]).toBe(1000)
    expect(claimDueSql(10_000).params[0]).toBe(100)
    expect(purgeDoneSql(0).params[0]).toBe(3)
    expect(enqueueSql({ kind: "k", dedupeKey: "d", payload: {}, maxAttempts: 999 }).params[4]).toBe(50)
  })

  it("the fencing token and the 'processing' state are part of every completion / failure", () => {
    expect(completeSql("i", "t", "o").sql).toMatch(/"leaseToken" = \$2::uuid AND "status" = 'processing'/)
    expect(markFailedSql("i", "t", "c").sql).toMatch(/"leaseToken" = \$2::uuid AND "status" = 'sending'/)
    expect(claimDueSql(1).sql).toContain("FOR UPDATE OF c SKIP LOCKED")
    // per-aggregate order and staleness are part of every claim
    expect(claimDueSql(1).sql).toMatch(/NOT EXISTS[\s\S]*"aggregateKey" = c."aggregateKey"[\s\S]*\("pending", "sending"\)|NOT EXISTS[\s\S]*"aggregateKey" = c."aggregateKey"/)
    expect(claimDueSql(1).sql).toContain(`(c."notAfter" IS NULL OR c."notAfter" >= now())`)
  })
})

describe("explainable diagnosis", () => {
  it("healthy → no finding", () => {
    expect(diagnoseReliability({ inbox: {}, outbox: {} })).toEqual([])
  })
  it("each finding says what, likely cause, impact and action; most severe first", () => {
    const f = diagnoseReliability({
      inbox: { stuck: 2, failed: 1, maxAttemptsOpen: 7 },
      outbox: { dead: 1, due: 4, retrying: 0, oldestUnsentSec: 3600, stuckSending: 1 },
    })
    expect(f.map((x) => x.code)).toEqual(["outbox_dead", "inbox_poison_event", "outbox_worker_not_running", "outbox_worker_crashed", "inbox_worker_crashed"])
    for (const x of f) for (const k of ["what", "likelyCause", "impact", "action"] as const) expect(x[k].length).toBeGreaterThan(10)
    expect(f.find((x) => x.code === "outbox_worker_crashed")!.impact).toMatch(/DUPLICATE is possible/)
  })
  it("a provider failing is told apart from a worker that is not running", () => {
    const failing = diagnoseReliability({ inbox: {}, outbox: { due: 3, retrying: 3, oldestUnsentSec: 3600 } })
    expect(failing[0]!.code).toBe("outbox_provider_failing")
  })
})

describe("migration 20261202090000_webhook_inbox_outbox", () => {
  it("is explicit (no IF NOT EXISTS), isolated (no foreign key) and constrains the states", () => {
    expect(MIGRATION).not.toMatch(/IF NOT EXISTS/i)
    expect(MIGRATION).not.toMatch(/REFERENCES|FOREIGN KEY/i)
    for (const c of ["WebhookInbox_status_check", "WebhookInbox_done_has_no_payload", "Outbox_attempts_bounded", "Outbox_sending_has_lease"])
      expect(MIGRATION).toContain(c)
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX "WebhookInbox_provider_eventKey_key"/)
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX "Outbox_dedupeKey_key"/)
  })

  it("every table of the migration is a Prisma model", () => {
    const schema = readFileSync("prisma/schema.prisma", "utf8")
    for (const t of ["WebhookInbox", "WebhookResourceVersion", "Outbox"]) {
      expect(MIGRATION).toContain(`CREATE TABLE "${t}"`)
      expect(schema).toMatch(new RegExp(`^model ${t} \\{`, "m"))
    }
  })
})

describe("not wired — table missing → nothing in the app can fail", () => {
  it("not wired: no runtime module imports lib/reliability (only tests, the SQL proofs and the READ-ONLY ops report)", () => {
    // The ops report reads in a server-enforced read-only session and is run by hand: it is not wiring.
    const READ_ONLY_TOOLS = new Set([join("scripts", "report-reconciliation.ts")])
    const hits: string[] = []
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        if (e === "node_modules" || e.startsWith(".")) continue
        const p = join(d, e)
        if (statSync(p).isDirectory()) walk(p)
        else if (/\.(ts|tsx|mjs)$/.test(e) && !p.includes("__tests__") && !p.startsWith(join("lib", "reliability")) && !p.startsWith(join("scripts", "sql"))) {
          if (/lib\/reliability\//.test(readFileSync(p, "utf8")) && !READ_ONLY_TOOLS.has(p)) hits.push(p)
        }
      }
    }
    for (const root of ["app", "lib", "components", "scripts"]) walk(root)
    expect(hits).toEqual([])
  })
})

describe("outbox contract 02/12 — ordering, staleness, dead-letter replay (pure; proven on PostgreSQL by the harness)", () => {
  it("enqueue carries aggregateKey (trimmed, ≤ 200) and notAfter", async () => {
    const { enqueueSql } = await import("@/lib/reliability/outbox-sql")
    const b = enqueueSql({ kind: "k", dedupeKey: "d", payload: {}, aggregateKey: "  order:1 ", notAfter: new Date("2026-12-03T00:00:00Z") })
    expect(b.params.slice(6)).toEqual(["order:1", "2026-12-03T00:00:00.000Z"])
    expect(enqueueSql({ kind: "k", dedupeKey: "d", payload: {}, aggregateKey: "  " }).params[6]).toBeNull()
  })
  it("replay: only a dead row, bounded (5), not past notAfter, at most +10 attempts, audited", async () => {
    const { replayDeadSql } = await import("@/lib/reliability/outbox-sql")
    const b = replayDeadSql("id", "  ops:julien ", 99)
    expect(b.sql).toMatch(/"status" = 'dead' AND "replayCount" < 5 AND \("notAfter" IS NULL OR "notAfter" > now\(\)\)/)
    expect(b.params).toEqual(["id", "ops:julien", 10])
    expect(replayDeadSql("id", "   ").params[1]).toBe("unknown")
  })
  it("expiry never touches a row being sent right now (live lease)", async () => {
    const { expireStaleSql } = await import("@/lib/reliability/outbox-sql")
    expect(expireStaleSql().sql).toContain(`("status" = 'sending' AND "leaseUntil" < now())`)
  })
})
