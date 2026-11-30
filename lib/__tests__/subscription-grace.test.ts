import { readFileSync } from "node:fs"

import { beforeEach, describe, expect, it, vi } from "vitest"
import type Stripe from "stripe"

/**
 * 7-day grace period on a failed renewal (owner decision 2026-11-30). Each scenario keeps a simulated "Stripe" and a
 * simulated customer plan state, replays what Stripe can really do (late, duplicated, concurrent, out of order events,
 * payment during / after the grace) and checks the plan actions and the notices.
 */
const calls: string[] = []
const plan = { held: true } // does the customer currently hold a paid plan (what the deactivators / syncs change)
const rec = (name: string, effect?: "on" | "off") => (sub: Stripe.Subscription) => {
  calls.push(`${name}:${sub.status}`)
  if (effect === "on") plan.held = true
  if (effect === "off") plan.held = false
  return Promise.resolve({})
}

vi.mock("@/lib/prisma", () => ({ prisma: {} }))
vi.mock("@/lib/stripe-pro", () => ({
  subscriptionHasProPrice: () => true,
  activateProFromCheckoutSession: vi.fn(),
  deactivateProFromSubscription: rec("pro-off", "off"),
  syncProFromSubscriptionUpdate: rec("pro-sync", "on"),
}))
vi.mock("@/lib/stripe-radar", () => ({
  subscriptionHasRadarPrice: () => false,
  syncRadarFromSubscription: rec("radar-sync"),
  deactivateRadarFromSubscription: rec("radar-off"),
}))
vi.mock("@/lib/stripe-growth", () => ({
  subscriptionHasGrowthPrice: () => false,
  syncGrowthFromSubscription: rec("growth-sync"),
  deactivateGrowthFromSubscription: rec("growth-off"),
}))
vi.mock("@/lib/marketplace-checkout-fulfill", () => ({
  ensureMarketplaceCheckoutFulfilled: vi.fn(),
  marketplaceCheckoutNeedsFulfillment: vi.fn(),
}))
vi.mock("@/lib/transfers/schedule-from-checkout", () => ({ scheduleMarketplaceTransferAttempts: vi.fn() }))
vi.mock("@/lib/stripe-invoice-payment-failed", () => ({ handleStripeInvoicePaymentFailed: vi.fn() }))
vi.mock("@/lib/stripe-charge-refunded", () => ({ handleStripeChargeRefunded: vi.fn() }))
vi.mock("@/inngest/client", () => ({ inngest: { send: vi.fn() } }))

const { applySubscriptionStateById, applySubscriptionEventFromCurrentState, handleSubscriptionRenewalFailed } =
  await import("@/lib/stripe-webhook-processor")
const { entitlementFor, SUBSCRIPTION_GRACE_MS, asEntitledForSync, isNonPaymentRemoval } = await import(
  "@/lib/subscription-grace"
)
const { runSubscriptionGraceSweep, cronTriggerOf } = await import("@/lib/subscription-grace-sweep.server")
const { graceEnforcementMode, graceReportRow } = await import("@/lib/subscription-grace")
const { renderDunningEmail } = await import("@/lib/emails/send-subscription-dunning")

const DAY = 24 * 60 * 60 * 1000
const T0 = Date.parse("2026-12-01T09:00:00Z") // renewal invoice created (first failure)

function invoice(o: Partial<Stripe.Invoice> = {}): Stripe.Invoice {
  return {
    id: "in_1",
    status: "open",
    created: T0 / 1000,
    hosted_invoice_url: "https://invoice.stripe.com/i/acct_x/test_123",
    ...o,
  } as Stripe.Invoice
}
function sub(status: Stripe.Subscription.Status, o: Record<string, unknown> = {}): Stripe.Subscription {
  return {
    id: "sub_1",
    status,
    customer: "cus_1",
    items: { data: [] },
    metadata: {},
    latest_invoice: status === "past_due" ? invoice() : null,
    cancellation_details: null,
    ...o,
  } as unknown as Stripe.Subscription
}

let stripeNow: Stripe.Subscription
const retrieve = vi.fn(async () => stripeNow)
const listNone = vi.fn(async () => [] as Stripe.Subscription[])
const notices: Array<{ notice: string; graceEndsAtMs: number; invoiceUrl: string | null }> = []
const notify = vi.fn(async (n: { notice: string; graceEndsAtMs: number; invoiceUrl: string | null }) => {
  notices.push(n)
})
const hasPaidPlan = vi.fn(async () => plan.held)
const apply = (nowMs: number, eventType = "grace_sweep", enforcement: "apply" | "report" | "off" = "apply") =>
  applySubscriptionStateById({
    subscriptionId: "sub_1",
    eventType,
    deps: { retrieve, listByCustomer: listNone, nowMs, notify: notify as never, hasPaidPlan, enforcement },
  })

beforeEach(() => {
  calls.length = 0
  notices.length = 0
  plan.held = true
  notify.mockClear()
  retrieve.mockClear()
})

describe("entitlementFor — the rule", () => {
  it.each([
    ["active", undefined, true, "active"],
    ["trialing", undefined, true, "trialing"],
    ["unpaid", undefined, false, "unpaid"],
    ["incomplete", undefined, false, "incomplete"],
    ["incomplete_expired", undefined, false, "incomplete_expired"],
    ["paused", undefined, false, "paused"],
  ] as const)("%s → entitled=%s", (status, _x, entitled, reason) => {
    expect(entitlementFor(sub(status))).toMatchObject({ entitled, reason })
  })

  it("past_due: entitled during 7 days from the unpaid invoice, then not (boundary exact)", () => {
    expect(entitlementFor(sub("past_due"), T0)).toMatchObject({ entitled: true, reason: "grace", graceEndsAtMs: T0 + 7 * DAY })
    expect(entitlementFor(sub("past_due"), T0 + 7 * DAY - 1).entitled).toBe(true)
    expect(entitlementFor(sub("past_due"), T0 + 7 * DAY)).toMatchObject({ entitled: false, reason: "grace_expired" })
    expect(SUBSCRIPTION_GRACE_MS).toBe(7 * DAY)
  })

  it("past_due without a datable invoice → no grace (never an open-ended one)", () => {
    expect(entitlementFor(sub("past_due", { latest_invoice: "in_1" }), T0)).toMatchObject({ entitled: false, reason: "grace_unknown_start" })
    expect(entitlementFor(sub("past_due", { latest_invoice: invoice({ status: "paid" }) }), T0).entitled).toBe(false)
  })

  it("cancellation: voluntary, non-payment and dispute are told apart; only non-payment is a 'suspension'", () => {
    const c = (reason: string | null) => entitlementFor(sub("canceled", { cancellation_details: { reason } }))
    expect(c("cancellation_requested").reason).toBe("canceled_voluntary")
    expect(c("payment_failed").reason).toBe("canceled_nonpayment")
    expect(c("payment_disputed").reason).toBe("canceled_dispute")
    expect(c(null).reason).toBe("canceled_other")
    expect(isNonPaymentRemoval("canceled_nonpayment")).toBe(true)
    expect(isNonPaymentRemoval("grace_expired")).toBe(true)
    expect(isNonPaymentRemoval("unpaid")).toBe(true)
    expect(isNonPaymentRemoval("canceled_voluntary")).toBe(false)
    expect(isNonPaymentRemoval("canceled_dispute")).toBe(false)
  })

  it("a refund does not change access: the decision reads the subscription status only", () => {
    // A refunded invoice leaves the subscription `active` at Stripe — still entitled.
    expect(entitlementFor(sub("active", { latest_invoice: invoice({ status: "paid" }) })).entitled).toBe(true)
    const src = readFileSync("lib/stripe-webhook-processor.ts", "utf8")
    const refunded = src.slice(src.indexOf('case "charge.refunded": {'), src.indexOf('case "charge.refunded": {') + 250)
    expect(refunded).not.toMatch(/applySubscription|deactivate|lockSubscription/)
  })

  it("asEntitledForSync only relabels past_due (nothing else changes)", () => {
    const s = sub("past_due")
    expect(asEntitledForSync(s)).toMatchObject({ status: "active", id: "sub_1", latest_invoice: s.latest_invoice })
    expect(asEntitledForSync(sub("canceled")).status).toBe("canceled")
  })
})

describe("grace period — lifecycle", () => {
  it("day 0–6: the plan is KEPT (synced as entitled), nothing removed, no suspension notice", async () => {
    stripeNow = sub("past_due")
    for (const d of [0, 3, 6.9]) await apply(T0 + d * DAY)
    expect(calls.every((c) => c === "pro-sync:active" || c.startsWith("radar-sync") || c.startsWith("growth-sync"))).toBe(true)
    expect(calls.some((c) => c.includes("-off"))).toBe(false)
    expect(notices).toEqual([])
  })

  it("day 7 unpaid: paid features suspended, ONE notice with the pay link, even if run again", async () => {
    stripeNow = sub("past_due")
    expect(await apply(T0 + 7 * DAY)).toBe("remove")
    expect(calls).toContain("pro-off:past_due")
    expect(notices).toEqual([
      { notice: "suspended", customerId: "cus_1", subscriptionId: "sub_1", graceEndsAtMs: T0 + 7 * DAY, invoiceUrl: invoice().hosted_invoice_url },
    ])
    await apply(T0 + 7.1 * DAY) // next sweep
    await apply(T0 + 8 * DAY) // a late event
    expect(notices).toHaveLength(1)
  })

  it("payment during the grace: re-granted, never suspended", async () => {
    stripeNow = sub("past_due")
    await apply(T0 + 2 * DAY)
    stripeNow = sub("active") // the customer paid
    await apply(T0 + 8 * DAY)
    expect(calls.some((c) => c.includes("-off"))).toBe(false)
    expect(notices).toEqual([])
  })

  it("payment AFTER the suspension: reactivated automatically", async () => {
    stripeNow = sub("past_due")
    await apply(T0 + 7 * DAY)
    expect(plan.held).toBe(false)
    stripeNow = sub("active")
    await apply(T0 + 9 * DAY, "customer.subscription.updated")
    expect(plan.held).toBe(true)
    expect(calls.at(-1)).toBe("pro-sync:active")
  })

  it("late / out-of-order event: an old 'updated: past_due' after the payment changes nothing", async () => {
    stripeNow = sub("active")
    const stale = { id: "evt_old", type: "customer.subscription.updated", data: { object: sub("past_due") } } as unknown as Stripe.Event
    expect(await applySubscriptionEventFromCurrentState(stale, retrieve, listNone, { nowMs: T0 + 20 * DAY, notify: notify as never, hasPaidPlan, enforcement: "apply" })).toBe(
      "grant_or_refresh",
    )
    expect(notices).toEqual([])
  })

  it("voluntary cancellation during the grace: removed, but NO suspension notice", async () => {
    stripeNow = sub("canceled", { cancellation_details: { reason: "cancellation_requested" } })
    await apply(T0 + 2 * DAY, "customer.subscription.deleted")
    expect(calls).toContain("pro-off:canceled")
    expect(notices).toEqual([])
  })

  it("Stripe ends the dunning (canceled for non-payment): removed with ONE notice if the plan was still held", async () => {
    stripeNow = sub("canceled", { cancellation_details: { reason: "payment_failed" } })
    await apply(T0 + 21 * DAY, "customer.subscription.deleted")
    expect(notices).toHaveLength(1)
  })

  it("duplicated + concurrent deliveries at expiry, serialised by the per-subscription lock: one suspension, one notice", async () => {
    stripeNow = sub("past_due")
    let chain = Promise.resolve() as Promise<unknown>
    const locked = <T>(f: () => Promise<T>): Promise<T> => {
      const run = chain.then(f)
      chain = run.catch(() => {})
      return run
    } // models pg_advisory_xact_lock on the subscription
    await Promise.all([1, 2, 3, 4].map(() => locked(() => apply(T0 + 7 * DAY))))
    expect(notices).toHaveLength(1)
  })

  it("another subscription of the customer still in ITS grace keeps the plan", async () => {
    stripeNow = sub("canceled", { cancellation_details: { reason: "payment_failed" } })
    const other = sub("past_due", { id: "sub_2", latest_invoice: invoice({ created: (T0 + 5 * DAY) / 1000 }) })
    await applySubscriptionStateById({
      subscriptionId: "sub_1",
      eventType: "customer.subscription.deleted",
      deps: { retrieve, listByCustomer: async () => [other], nowMs: T0 + 8 * DAY, notify: notify as never, hasPaidPlan, enforcement: "apply" },
    })
    expect(calls).toContain("pro-sync:active") // sub_2 re-applied, as entitled
    expect(calls).not.toContain("pro-off:canceled")
  })
})

describe("invoice.payment_failed → 'grace started' notice", () => {
  const inv = (o: Record<string, unknown>) =>
    ({
      id: "in_1",
      created: T0 / 1000,
      customer: "cus_1",
      billing_reason: "subscription_cycle",
      attempt_count: 1,
      hosted_invoice_url: "https://invoice.stripe.com/i/x",
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_1" } },
      ...o,
    }) as unknown as Stripe.Invoice

  it("first failed renewal attempt → one notice with the grace end date", async () => {
    const n = vi.fn(async () => {})
    expect(await handleSubscriptionRenewalFailed(inv({}), { notify: n })).toBe("notified")
    expect(n).toHaveBeenCalledWith(expect.objectContaining({ notice: "grace_started", graceEndsAtMs: T0 + 7 * DAY }))
  })

  it.each([
    ["a retry (attempt 2)", { attempt_count: 2 }],
    ["a first subscription payment (not a renewal)", { billing_reason: "subscription_create" }],
    ["a marketplace order invoice (no subscription)", { parent: null }],
    ["no customer", { customer: null }],
  ])("%s → no notice", async (_label, o) => {
    const n = vi.fn(async () => {})
    expect(await handleSubscriptionRenewalFailed(inv(o), { notify: n })).toBe("skipped")
    expect(n).not.toHaveBeenCalled()
  })

  it("a mail failure never fails the webhook", async () => {
    await expect(handleSubscriptionRenewalFailed(inv({}), { notify: async () => Promise.reject(new Error("smtp")) })).resolves.toBe("skipped")
  })
})

describe("SUBSCRIPTION_GRACE_SWEEP — report by default: no suspension unless the owner sets exactly 'apply'", () => {
  it.each([
    [undefined, "report"],
    ["", "report"],
    ["report", "report"],
    ["APPLY", "report"], // a typo never suspends anyone
    ["apply ", "report"],
    ["true", "report"],
    ["off", "off"],
    ["apply", "apply"],
  ])("%j → %s", (raw, mode) => {
    expect(graceEnforcementMode(raw as string | undefined)).toBe(mode)
  })

  it.each(["report", "off"] as const)("%s: an expired grace is HELD on the webhook path — plan kept, no notice", async (mode) => {
    stripeNow = sub("past_due")
    expect(await apply(T0 + 30 * DAY, "customer.subscription.updated", mode)).toBe("suspension_held")
    expect(calls.some((c) => c.includes("-off"))).toBe(false)
    expect(plan.held).toBe(true)
    expect(notices).toEqual([])
  })

  it.each(["report", "off"] as const)("%s: an undatable past_due is held too (no suspension by the grace logic)", async (mode) => {
    stripeNow = sub("past_due", { latest_invoice: "in_1" })
    expect(await apply(T0, "customer.subscription.updated", mode)).toBe("suspension_held")
    expect(calls.some((c) => c.includes("-off"))).toBe(false)
  })

  it("the env variable decides when no mode is injected (unset → report → held)", async () => {
    const before = process.env.SUBSCRIPTION_GRACE_SWEEP
    delete process.env.SUBSCRIPTION_GRACE_SWEEP
    try {
      stripeNow = sub("past_due")
      const r = await applySubscriptionStateById({
        subscriptionId: "sub_1",
        eventType: "customer.subscription.updated",
        deps: { retrieve, listByCustomer: listNone, nowMs: T0 + 30 * DAY, notify: notify as never, hasPaidPlan },
      })
      expect(r).toBe("suspension_held")
      expect(calls.some((c) => c.includes("-off"))).toBe(false)
    } finally {
      if (before === undefined) delete process.env.SUBSCRIPTION_GRACE_SWEEP
      else process.env.SUBSCRIPTION_GRACE_SWEEP = before
    }
  })

  it("report/off never hold back what is NOT a grace decision: unpaid and Stripe cancellations are removed as before", async () => {
    stripeNow = sub("unpaid")
    expect(await apply(T0 + 30 * DAY, "customer.subscription.updated", "report")).toBe("remove")
    stripeNow = sub("canceled", { cancellation_details: { reason: "cancellation_requested" } })
    expect(await apply(T0 + 30 * DAY, "customer.subscription.deleted", "off")).toBe("remove")
  })
})

describe("grace sweep (/api/cron/subscription-grace)", () => {
  const list = (subs: Stripe.Subscription[]) => () =>
    ({
      async *[Symbol.asyncIterator]() {
        for (const s of subs) yield s
      },
    }) as AsyncIterable<Stripe.Subscription>
  const inGrace = sub("past_due", { id: "sub_in" })
  const expired = sub("past_due", { id: "sub_exp", latest_invoice: invoice({ created: (T0 - 10 * DAY) / 1000 }) })
  const undatable = sub("past_due", { id: "sub_undated", latest_invoice: "in_x" })

  it("report (default): every past_due subscription listed with grace start, end and age — and NOTHING written", async () => {
    const applyOne = vi.fn(async () => {})
    const r = await runSubscriptionGraceSweep({ listPastDue: list([inGrace, expired, undatable]), applyOne, nowMs: () => T0 + DAY })
    expect(r.mode).toBe("report")
    expect(applyOne).not.toHaveBeenCalled()
    expect(r).toMatchObject({ seen: 3, inGrace: 1, expired: 2, applied: 0 })
    expect(r.report).toEqual([
      { subscriptionId: "sub_in", reason: "grace", graceStart: "2026-12-01T09:00:00.000Z", graceEnd: "2026-12-08T09:00:00.000Z", ageDays: 1, wouldSuspend: false },
      { subscriptionId: "sub_exp", reason: "grace_expired", graceStart: "2026-11-21T09:00:00.000Z", graceEnd: "2026-11-28T09:00:00.000Z", ageDays: 11, wouldSuspend: true },
      { subscriptionId: "sub_undated", reason: "grace_unknown_start", graceStart: null, graceEnd: null, ageDays: null, wouldSuspend: true },
    ])
  })

  it("report lines carry no customer data (ids and dates only)", () => {
    const row = graceReportRow(sub("past_due", { customer: "cus_secret", metadata: { email: "a@b.c" } }), T0)
    expect(JSON.stringify(row)).not.toMatch(/cus_secret|a@b\.c/)
  })

  it("apply: only expired graces are written; subscriptions still in grace are left alone", async () => {
    const applyOne = vi.fn(async () => {})
    const r = await runSubscriptionGraceSweep({ mode: "apply", listPastDue: list([inGrace, expired]), applyOne, nowMs: () => T0 + DAY })
    expect(applyOne.mock.calls).toEqual([["sub_exp"]])
    expect(r).toMatchObject({ seen: 2, applied: 1, failed: 0, truncated: false })
  })

  it("off: does not even list", async () => {
    const listPastDue = vi.fn(list([expired]))
    expect((await runSubscriptionGraceSweep({ mode: "off", listPastDue })).seen).toBe(0)
    expect(listPastDue).not.toHaveBeenCalled()
  })

  it("bounded: stops at maxSubscriptions and says so; one failure does not stop the others", async () => {
    let n = 0
    const applyOne = vi.fn(async () => {
      if (n++ === 0) throw new Error("lock timeout")
    })
    const many = Array.from({ length: 5 }, (_, i) => ({ ...expired, id: `sub_${i}` }) as Stripe.Subscription)
    vi.spyOn(console, "error").mockImplementation(() => {})
    const r = await runSubscriptionGraceSweep({ mode: "apply", listPastDue: list(many), applyOne, nowMs: () => T0 + DAY, maxSubscriptions: 3 })
    expect(r).toMatchObject({ seen: 3, applied: 2, failed: 1, truncated: true })
  })

  it("the sweep writes only in apply, through the same decision and lock; the cron is scheduled and protected", () => {
    const src = readFileSync("lib/subscription-grace-sweep.server.ts", "utf8")
    expect(src).toMatch(/if \(mode !== "apply"\) continue/)
    expect(src).toMatch(/await lockSubscription\(tx, subscriptionId\)\s*\n\s*await applySubscriptionStateById\(/)
    expect(readFileSync("app/api/cron/subscription-grace/route.ts", "utf8")).toMatch(/const denied = authorizeCronRequest\(req\)\s*\n\s*if \(denied\) return denied/)
  })

  it("exactly ONE scheduler: the Vercel cron every 30 min with room for the 50 s budget; GitHub Actions no longer calls it", () => {
    const vercel = JSON.parse(readFileSync("vercel.json", "utf8")) as {
      crons: { path: string; schedule: string }[]
      functions: Record<string, { maxDuration?: number }>
    }
    const crons = vercel.crons.filter((c) => c.path === "/api/cron/subscription-grace")
    expect(crons).toHaveLength(1)
    const minutes = crons[0].schedule.split(" ")[0].split(",").map(Number)
    expect(crons[0].schedule.split(" ").slice(1).join(" ")).toBe("* * * *") // every hour…
    expect(minutes).toHaveLength(2) // …twice: every 30 min
    expect(Math.abs(minutes[1] - minutes[0])).toBe(30)
    expect(minutes.every((m) => m !== 0 && m !== 30)).toBe(true) // off the :00/:30 peak
    // the catch-all "app/api/**/*" is 10 s: the sweep needs its own entry ≥ its 50 s budget
    expect(vercel.functions["app/api/cron/subscription-grace/route.ts"]?.maxDuration ?? 0).toBeGreaterThanOrEqual(55)
    expect(readFileSync(".github/workflows/scheduled-crons.yml", "utf8")).not.toContain("subscription-grace")
  })

  it("the trigger is logged: Vercel's cron user agent → vercel-cron, anything else → manual", async () => {
    expect(cronTriggerOf("vercel-cron/1.0")).toBe("vercel-cron")
    expect(cronTriggerOf("  Vercel-Cron/2.1 ")).toBe("vercel-cron")
    for (const ua of [null, undefined, "", "curl/8.5.0", "Mozilla/5.0 vercel-cron/1.0"]) expect(cronTriggerOf(ua)).toBe("manual")
    const log = vi.spyOn(console, "log").mockImplementation(() => {})
    const r = await runSubscriptionGraceSweep({ listPastDue: list([]), trigger: "vercel-cron" })
    expect(r).toMatchObject({ trigger: "vercel-cron", applied: 0 })
    expect(log).toHaveBeenCalledWith("[subscription-grace]", expect.objectContaining({ trigger: "vercel-cron" }))
    expect(readFileSync("app/api/cron/subscription-grace/route.ts", "utf8")).toMatch(
      /runSubscriptionGraceSweep\(\{ trigger: cronTriggerOf\(req\.headers\.get\("user-agent"\)\) \}\)/,
    )
  })

  it("a scheduled call with no variable set is REPORT: expired subscriptions listed, nothing applied", async () => {
    const prev = process.env.SUBSCRIPTION_GRACE_SWEEP
    delete process.env.SUBSCRIPTION_GRACE_SWEEP
    try {
      const applyOne = vi.fn(async () => {})
      vi.spyOn(console, "log").mockImplementation(() => {})
      const r = await runSubscriptionGraceSweep({ listPastDue: list([expired, expired]), applyOne, nowMs: () => T0 + DAY, trigger: "vercel-cron" })
      expect(r).toMatchObject({ mode: "report", trigger: "vercel-cron", expired: 2, applied: 0 })
      expect(applyOne).not.toHaveBeenCalled()
    } finally {
      if (prev === undefined) delete process.env.SUBSCRIPTION_GRACE_SWEEP
      else process.env.SUBSCRIPTION_GRACE_SWEEP = prev
    }
  })

  it("two overlapping runs in apply cannot apply one subscription twice concurrently — the per-subscription lock serialises them", async () => {
    let inside = 0
    let maxInside = 0
    const held = new Map<string, Promise<void>>()
    // model of lockSubscription: pg_advisory_xact_lock serialises callers on the same subscription id
    const applyOne = async (id: string) => {
      const prevHold = held.get(id) ?? Promise.resolve()
      let release!: () => void
      held.set(id, prevHold.then(() => new Promise<void>((r) => (release = r))))
      await prevHold
      inside++
      maxInside = Math.max(maxInside, inside)
      await new Promise((r) => setTimeout(r, 5))
      inside--
      release()
    }
    vi.spyOn(console, "log").mockImplementation(() => {})
    const run = () => runSubscriptionGraceSweep({ mode: "apply", listPastDue: list([expired]), applyOne, nowMs: () => T0 + DAY })
    const [a, b] = await Promise.all([run(), run()])
    expect(a.applied + b.applied).toBe(2)
    expect(maxInside).toBe(1)
    // and the real sweep takes that lock before deciding (asserted on the source above)
    expect(readFileSync("lib/subscription-grace-sweep.server.ts", "utf8")).toMatch(/await lockSubscription\(tx, subscriptionId\)/)
  })
})

describe("reactivation after payment — confirmation e-mail", () => {
  const paid = (o: Record<string, unknown> = {}) =>
    sub("active", { latest_invoice: invoice({ status: "paid", billing_reason: "subscription_cycle", ...o }) })

  it("paid renewal after a suspension (plan not held) → plan granted + ONE 'reactivated' notice", async () => {
    plan.held = false
    stripeNow = paid()
    await apply(T0 + 9 * DAY, "customer.subscription.updated")
    await apply(T0 + 9 * DAY, "customer.subscription.updated") // duplicate delivery
    expect(plan.held).toBe(true)
    expect(notices.filter((n) => n.notice === "reactivated")).toHaveLength(1)
  })

  it("ordinary renewal (plan held) → no notice; recovery DURING the grace (plan kept) → no notice", async () => {
    stripeNow = paid()
    await apply(T0 + 30 * DAY, "customer.subscription.updated")
    expect(notices).toEqual([])
  })

  it("first subscription (billing_reason subscription_create) → never a 'reactivated' notice", async () => {
    plan.held = false
    stripeNow = paid({ billing_reason: "subscription_create" })
    await apply(T0, "customer.subscription.updated")
    expect(notices).toEqual([])
  })

  it("plan lookup failure → no notice (never a wrong 'welcome back'), plan still granted", async () => {
    plan.held = false
    stripeNow = paid()
    await applySubscriptionStateById({
      subscriptionId: "sub_1",
      eventType: "customer.subscription.updated",
      deps: { retrieve, listByCustomer: listNone, nowMs: T0, notify: notify as never, hasPaidPlan: async () => Promise.reject(new Error("db")) },
    })
    expect(notices).toEqual([])
    expect(plan.held).toBe(true)
  })
})

describe("notices — content", () => {
  it("French by default, English otherwise; date of the grace end; Stripe-hosted https link only; escaped", () => {
    const fr = renderDunningEmail({ notice: "grace_started", locale: null, graceEndsAtMs: T0 + 7 * DAY, invoiceUrl: "https://invoice.stripe.com/i/x" })
    expect(fr.subject).toMatch(/accès maintenu 7 jours/)
    expect(fr.html).toContain("8 décembre 2026")
    expect(fr.html).toContain('href="https://invoice.stripe.com/i/x"')
    const en = renderDunningEmail({ notice: "suspended", locale: "en", graceEndsAtMs: T0 + 7 * DAY, invoiceUrl: "https://evil.example/pay" })
    expect(en.subject).toMatch(/suspended/)
    expect(en.html).not.toContain("evil.example") // never a non-Stripe link
    expect(en.html).not.toMatch(/<a /)
  })

  it("all three notices exist in French and English, with no unfilled placeholder", () => {
    for (const notice of ["grace_started", "suspended", "reactivated"] as const) {
      for (const locale of ["fr", "en"]) {
        const r = renderDunningEmail({ notice, locale, graceEndsAtMs: T0, invoiceUrl: "https://invoice.stripe.com/i/x" })
        expect(r.subject.length, `${notice}/${locale}`).toBeGreaterThan(20)
        expect(r.html).not.toMatch(/undefined|\$\{|\{d\}/)
      }
    }
    const fr = renderDunningEmail({ notice: "reactivated", locale: "fr", graceEndsAtMs: T0, invoiceUrl: null })
    expect(fr.subject).toMatch(/réactivées/)
    expect(fr.html).not.toMatch(/<a /) // nothing to pay, no button
    expect(renderDunningEmail({ notice: "reactivated", locale: "en", graceEndsAtMs: T0, invoiceUrl: null }).subject).toMatch(/active again/)
  })
})
