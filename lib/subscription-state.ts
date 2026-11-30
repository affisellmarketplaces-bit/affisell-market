import type { Prisma } from "@prisma/client"
import type Stripe from "stripe"

import { entitlementFor, type Entitlement } from "@/lib/subscription-grace"

/**
 * Subscription state guard — a plan (Pro, Radar, Growth) is granted or removed from the subscription's CURRENT state at
 * Stripe, never from the copy inside a webhook event.
 *
 * Why: Stripe does not deliver events in order and retries them for days. A `customer.subscription.updated` carrying
 * `status: "active"` that arrives AFTER `customer.subscription.deleted` (or a late `checkout.session.completed`)
 * used to re-grant a plan that was cancelled. Re-reading the subscription makes every delivery — repeated, delayed,
 * concurrent, out of order — converge on the same answer: what Stripe says now.
 *
 * A failed read throws (the webhook is recorded failed and Stripe retries): acting on a stale copy is worse than
 * acting later.
 */
export const ENTITLING_SUBSCRIPTION_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set(["active", "trialing"])

export type CurrentSubscription =
  | { kind: "current"; subscription: Stripe.Subscription; entitled: boolean; entitlement: Entitlement }
  /** Stripe no longer knows the subscription (deleted): never entitling. */
  | { kind: "gone" }

export type SubscriptionRetriever = (id: string) => Promise<Stripe.Subscription>

function isResourceMissing(e: unknown): boolean {
  const err = e as { code?: string; statusCode?: number; raw?: { code?: string } } | null
  return Boolean(
    err && (err.code === "resource_missing" || err.raw?.code === "resource_missing" || err.statusCode === 404),
  )
}

/**
 * Entitlement includes the 7-day grace period on a failed renewal (lib/subscription-grace.ts): `retrieve` must expand
 * `latest_invoice` so a `past_due` subscription can be dated; without it, `past_due` gets no grace (pre-grace rule).
 */
export async function readCurrentSubscription(
  id: string,
  retrieve: SubscriptionRetriever,
  nowMs: number = Date.now(),
): Promise<CurrentSubscription> {
  try {
    const subscription = await retrieve(id)
    const entitlement = entitlementFor(subscription, nowMs)
    return { kind: "current", subscription, entitled: entitlement.entitled, entitlement }
  } catch (e) {
    if (isResourceMissing(e)) return { kind: "gone" }
    throw e
  }
}

export type SubscriptionTransition = "grant_or_refresh" | "remove"

/**
 * Decides what a subscription event may do, from the current state only. The event type and its embedded status are
 * logged for the trace but do not decide.
 */
export function decideSubscriptionTransition(current: CurrentSubscription): SubscriptionTransition {
  return current.kind === "current" && current.entitled ? "grant_or_refresh" : "remove"
}

export function logSubscriptionTransition(payload: {
  eventId?: string
  eventType: string
  subscriptionId: string
  eventStatus: string | null
  current: CurrentSubscription
  transition: SubscriptionTransition
}): void {
  const currentStatus = payload.current.kind === "current" ? payload.current.subscription.status : "gone"
  const ent = payload.current.kind === "current" ? payload.current.entitlement : null
  console.log("[subscription-state]", {
    reason: ent?.reason ?? "gone",
    graceEndsAt: ent?.graceEndsAtMs ? new Date(ent.graceEndsAtMs).toISOString() : null,
    eventId: payload.eventId ?? null,
    eventType: payload.eventType,
    subscriptionId: payload.subscriptionId,
    eventStatus: payload.eventStatus,
    currentStatus,
    stale: payload.eventStatus !== null && payload.eventStatus !== currentStatus,
    transition: payload.transition,
  })
}

/**
 * Another subscription of the same customer that still entitles to the plan `hasPlanPrice` recognises (active or
 * trialing at Stripe now), or null. Pure: the caller lists the customer's subscriptions.
 */
export function otherEntitlingSubscription(
  others: readonly Stripe.Subscription[],
  hasPlanPrice: (s: Stripe.Subscription) => boolean,
  nowMs: number = Date.now(),
): Stripe.Subscription | null {
  // Same rule as the subscription itself, grace included (the listing expands `latest_invoice`).
  return others.find((s) => entitlementFor(s, nowMs).entitled && hasPlanPrice(s)) ?? null
}

export const SUBSCRIPTION_LOCK_PREFIX = "stripe-subscription:"

/**
 * Transaction-scoped advisory lock on one subscription (same pattern as the checkout fulfilment lock): the read of the
 * current Stripe state and the plan writes of two deliveries for the same subscription can no longer interleave.
 */
export async function lockSubscription(tx: Prisma.TransactionClient, subscriptionId: string): Promise<void> {
  if (!subscriptionId) return
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${SUBSCRIPTION_LOCK_PREFIX}${subscriptionId}`}))`
}
