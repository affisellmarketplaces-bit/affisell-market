import { beforeEach, describe, expect, it, vi } from "vitest"

const alerts = vi.hoisted(() => [] as string[])
vi.mock("@/lib/ops-webhook", () => ({ opsWebhookAlert: vi.fn(async (t: string) => void alerts.push(t)) }))
vi.mock("@/lib/prisma", () => ({ prisma: { order: { findMany: vi.fn(async () => []) }, processedWebhook: { findMany: vi.fn(async () => []) } } }))
vi.mock("@/lib/stripe", () => ({ getStripeClient: () => { throw new Error("tests inject a fake Stripe") } }))

import { checkWebhookSubscriptionHealth, runStripeHealthCron } from "@/lib/cron/stripe-health"

const OURS = "https://affisell-market.vercel.app/api/webhooks/stripe"
const MONEY = [
  "checkout.session.completed",
  "payment_intent.succeeded",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.closed",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
]

const stripeWith = (endpoints: Array<{ url: string; status?: string; enabled_events: string[] }>) => ({
  webhookEndpoints: {
    list: () =>
      (async function* () {
        for (const e of endpoints) yield e
      })(),
  },
})

describe("Stripe webhook subscription health (incident 03/12/2026)", () => {
  beforeEach(() => void alerts.splice(0))

  it("reproduces the incident: the only enabled endpoint receives 2 events → refunds and disputes are reported missing", async () => {
    const h = await checkWebhookSubscriptionHealth(
      stripeWith([
        { url: OURS, enabled_events: ["payment_intent.succeeded", "checkout.session.completed"] },
        { url: "https://old.replit.dev/api/webhooks/stripe", status: "disabled", enabled_events: ["*"] },
      ]),
    )
    expect(h.endpoints).toBe(1)
    expect(h.missingMoneyCritical).toEqual(MONEY.slice(2))
  })

  it("a disabled endpoint that receives everything does not count; neither does another app's route", async () => {
    const h = await checkWebhookSubscriptionHealth(
      stripeWith([
        { url: OURS, status: "disabled", enabled_events: ["*"] },
        { url: "https://x.supabase.co/functions/v1/stripe-webhook", enabled_events: ["*"] },
      ]),
    )
    expect(h).toEqual({ endpoints: 0, missingMoneyCritical: MONEY, error: null })
  })

  it("events may be split across two enabled endpoints of ours; '*' covers everything", async () => {
    expect(
      (
        await checkWebhookSubscriptionHealth(
          stripeWith([
            { url: OURS, enabled_events: MONEY.slice(0, 3) },
            { url: "https://affisell.com/api/webhooks/stripe/", enabled_events: MONEY.slice(3) },
          ]),
        )
      ).missingMoneyCritical,
    ).toEqual([])
    expect((await checkWebhookSubscriptionHealth(stripeWith([{ url: OURS, enabled_events: ["*"] }]))).missingMoneyCritical).toEqual([])
  })

  it("the hourly cron alerts ops when money events are missing, stays silent when complete, alerts when Stripe is unreadable", async () => {
    await runStripeHealthCron({ stripe: stripeWith([{ url: OURS, enabled_events: ["payment_intent.succeeded"] }]) })
    expect(alerts).toHaveLength(1)
    expect(alerts[0]).toContain("charge.refunded")

    alerts.splice(0)
    const ok = await runStripeHealthCron({ stripe: stripeWith([{ url: OURS, enabled_events: MONEY }]) })
    expect(alerts).toEqual([])
    expect(ok.webhooks.missingMoneyCritical).toEqual([])

    alerts.splice(0)
    await runStripeHealthCron({
      stripe: {
        webhookEndpoints: {
          list: () =>
            (async function* () {
              yield* []
              throw Object.assign(new Error("x"), { name: "StripeAuthenticationError" })
            })(),
        },
      },
    })
    expect(alerts[0]).toContain("StripeAuthenticationError")
  })
})
