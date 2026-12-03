import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/ops-webhook", () => ({ opsWebhookAlert: vi.fn() }))

import { runPayoutPreflightCron } from "@/lib/finance/payout-preflight-cron.server"

const list = <T,>(rows: T[]) => () =>
  (async function* () {
    for (const r of rows) yield r
  })()

function stripe(over: Record<string, unknown> = {}) {
  return {
    webhookEndpoints: { list: list([{ url: "https://affisell-market.vercel.app/api/webhooks/stripe", status: "enabled", enabled_events: ["payment_intent.succeeded", "checkout.session.completed"] }]) },
    transfers: { list: list([]) },
    refunds: { list: list([]) },
    disputes: { list: list([]) },
    charges: { list: list([]) },
    events: { list: list([]) },
    ...over,
  }
}

describe("FIN-07 — hourly payout preflight", () => {
  it("reproduces 03/12: endpoint subscribed to 2 events → BLOCKED, ops alerted with the failing check, no secret", async () => {
    const alerts: string[] = []
    const queries: string[] = []
    const db = {
      $queryRawUnsafe: async (q: string) => {
        queries.push(q)
        return []
      },
    }
    const r = await runPayoutPreflightCron({
      stripe: stripe() as never,
      db: db as never,
      stripeKey: "sk_test_SECRETVALUE",
      alert: async (t) => void alerts.push(t),
    })
    expect(r.verdict).toBe("BLOCKED")
    expect(r.blocked).toContain("webhook_subscription")
    expect(r.alerted).toBe(true)
    expect(alerts[0]).toContain("webhook_subscription")
    expect(alerts.join(" ")).not.toContain("SECRETVALUE")
    // read-only: every database statement the preflight sends is a SELECT / WITH
    expect(queries.length).toBeGreaterThan(0)
    for (const q of queries) expect(q.trim()).toMatch(/^(SELECT|WITH)\b/i)
  })

  it("a database that cannot be read is BLOCKED (no data is not 'no problem'), and alerted", async () => {
    const alerts: string[] = []
    const r = await runPayoutPreflightCron({
      stripe: stripe() as never,
      db: { $queryRawUnsafe: async () => { throw new Error("db down") } } as never,
      stripeKey: "sk_test_x",
      alert: async (t) => void alerts.push(t),
    })
    expect(r.verdict).toBe("BLOCKED")
    expect(alerts).toHaveLength(1)
  })

  it("Test / Live: a key of the other mode than AFFISELL_STRIPE_MODE is BLOCKED; a matching key passes this check", async () => {
    const run = (stripeKey: string, declaredMode: string) =>
      runPayoutPreflightCron({ stripe: stripe() as never, db: { $queryRawUnsafe: async () => [] } as never, stripeKey, declaredMode, alert: async () => {} })
    expect((await run("sk_live_x", "test")).blocked).toContain("stripe_key_mode")
    expect((await run("sk_test_x", "live")).blocked).toContain("stripe_key_mode")
    expect((await run("sk_test_x", "test")).blocked).not.toContain("stripe_key_mode")
  })
})
