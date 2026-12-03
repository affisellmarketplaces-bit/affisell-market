import { ensureCheckoutFulfilledForPaymentIntent } from "@/lib/marketplace-checkout-fulfill-before-settle"
import type { Prisma } from "@prisma/client"
import type Stripe from "stripe"
import StripeSdk from "stripe"
import { logSuppressedStripeEventEmail, suppressStripeEventEmails } from "@/lib/stripe-test-event-emails"

import { prisma } from "@/lib/prisma"
import {
  ensureMarketplaceCheckoutFulfilled,
  marketplaceCheckoutNeedsFulfillment,
} from "@/lib/marketplace-checkout-fulfill"
import {
  findOrderIdsForCheckoutSession,
  processMarketplaceCommissionForPaymentIntent,
} from "@/lib/stripe-marketplace-commission-split"
import { scheduleMarketplaceTransferAttempts } from "@/lib/transfers/schedule-from-checkout"
import { isDuplicateWebhookRecord, isReplayableWebhookRecord } from "@/lib/stripe-webhook-replay"
import { isInsufficientCapabilitiesError } from "@/lib/stripe-connect-transfer"
import {
  captureStripeWebhookException,
  logStripeWebhookError,
  logStripeWebhookInfo,
  stripeErrorFields,
} from "@/lib/stripe-webhook-observability"
import { getStripeClient } from "@/lib/stripe"
import { createBlindDropshipPaidNotifications } from "@/lib/blind-dropship-notifications"
import { handleStripeChargeRefunded } from "@/lib/stripe-charge-refunded"
import { handleStripeInvoicePaymentFailed } from "@/lib/stripe-invoice-payment-failed"
import {
  activateProFromCheckoutSession,
  deactivateProFromSubscription,
  syncProFromSubscriptionUpdate,
} from "@/lib/stripe-pro"
import {
  activateSponsorCampaignFromCheckout,
  isSponsorCheckoutSession,
} from "@/lib/sponsor/activate-sponsor-campaign"
import { inngest } from "@/inngest/client"
import { autoAcceptBaseLegalOnStripeKyc } from "@/lib/legal/stripe-kyc-legal-acceptance"

export type WebhookProcessResult = {
  orderId: string | null
  duplicate: boolean
  handled: boolean
  status?: string
  deferred?: boolean
}

type WebhookStatus = "success" | "failed" | "skipped"

async function syncUserCapabilitiesFromStripe(
  tx: Prisma.TransactionClient,
  stripeAccountId: string
) {
  const stripe = getStripeClient()
  const account = await stripe.accounts.retrieve(stripeAccountId)
  await tx.user.updateMany({
    where: { stripeAccountId },
    data: {
      stripeOnboardedAt: null,
      stripeCapabilities: account.capabilities as Prisma.InputJsonValue,
    },
  })
}

async function handleStripeTransferError(
  error: unknown,
  orderId: string | null,
  tx: Prisma.TransactionClient
) {
  const fields = stripeErrorFields(error)

  if (isInsufficientCapabilitiesError(error)) {
    const accountId = fields.accountId
    if (accountId) {
      await syncUserCapabilitiesFromStripe(tx, accountId)
    }
    logStripeWebhookError({
      level: "error",
      metric: "insufficient_capabilities_for_transfer",
      orderId,
      accountId: accountId ?? null,
      errorCode: "insufficient_capabilities_for_transfer",
      param: fields.param,
    })
    return
  }

  if (error instanceof Error && error.message.startsWith("AFFILIATE_ONBOARDING_REQUIRED:")) {
    const accountId = error.message.split(":")[1]?.trim()
    if (accountId) {
      await syncUserCapabilitiesFromStripe(tx, accountId)
    }
    logStripeWebhookError({
      level: "error",
      metric: "affiliate_onboarding_required",
      orderId,
      accountId: accountId ?? null,
    })
    return
  }

  if (error instanceof StripeSdk.errors.StripeError) {
    logStripeWebhookError({
      level: "error",
      metric: "stripe_error",
      orderId,
      errorCode: error.code ?? error.type,
      param: error.param ?? null,
      accountId: fields.accountId,
    })
    captureStripeWebhookException(error, { orderId, ...fields })
    return
  }

  captureStripeWebhookException(error, { orderId, phase: "webhook", ...fields })
}

async function processCheckoutSessionCompleted(
  event: Stripe.Event,
  tx: Prisma.TransactionClient
): Promise<{ orderId: string | null; status: WebhookStatus; error: string | null }> {
  const session = event.data.object as Stripe.Checkout.Session

  logStripeWebhookInfo({
    metric: "checkout.session.completed",
    eventId: event.id,
    sessionId: session.id,
    mode: session.mode,
    payment_status: session.payment_status,
    metadata: session.metadata,
  })

  if (session.mode === "subscription" && session.payment_status === "paid") {
    const { activateRadarFromCheckoutSession } = await import("@/lib/stripe-radar")
    const radarResult = await activateRadarFromCheckoutSession(session)
    if (radarResult.activated) {
      console.log("[radar-paywall]", {
        sessionId: session.id,
        activated: true,
        plan: radarResult.plan,
      })
      return { orderId: session.metadata?.orderId ?? null, status: "success", error: null }
    }

    const { activateGrowthFromCheckoutSession } = await import("@/lib/stripe-growth")
    const growthResult = await activateGrowthFromCheckoutSession(session)
    if (growthResult.activated) {
      console.log("[growth-paywall]", {
        sessionId: session.id,
        activated: true,
        plan: growthResult.plan,
      })
      return { orderId: session.metadata?.orderId ?? null, status: "success", error: null }
    }

    const proResult = await activateProFromCheckoutSession(session)
    console.log("[video-paywall]", {
      sessionId: session.id,
      activated: proResult.activated,
      reason: proResult.activated ? null : proResult.reason,
      radarSkip: radarResult.reason,
      growthSkip: growthResult.reason,
    })
    return { orderId: session.metadata?.orderId ?? null, status: "success", error: null }
  }

  if (session.mode === "payment" && session.payment_status === "paid" && isSponsorCheckoutSession(session)) {
    await activateSponsorCampaignFromCheckout(session, tx)
    return { orderId: null, status: "success", error: null }
  }

  if (session.mode === "payment" && session.payment_status === "paid") {
    const orderIds = await findOrderIdsForCheckoutSession(session.id)
    if (orderIds.length === 0) {
      logStripeWebhookError({
        metric: "checkout_orders_not_found",
        eventId: event.id,
        sessionId: session.id,
      })
      return { orderId: null, status: "skipped", error: "orders_not_found" }
    }

    const checkoutStarted = Date.now()
    let primaryOrderId = orderIds[0]!
    let scheduledAny = false
    let lastReason: string | null = null

    try {
      for (const orderId of orderIds) {
        const scheduled = await scheduleMarketplaceTransferAttempts(session, orderId, tx)
        if (scheduled.scheduled) {
          scheduledAny = true
          primaryOrderId = orderId
        } else {
          lastReason = scheduled.reason ?? null
          if (scheduled.reason === "already_settled") {
            scheduledAny = true
            primaryOrderId = orderId
          }
        }
      }

      if (!scheduledAny) {
        logStripeWebhookInfo({
          metric: "checkout_transfers_not_scheduled",
          orderId: primaryOrderId,
          orderCount: orderIds.length,
          reason: lastReason,
        })
        return {
          orderId: primaryOrderId,
          status: "success",
          error: lastReason,
        }
      }

      logStripeWebhookInfo({
        level: "info",
        metric: "webhook_checkout_completed",
        orderId: primaryOrderId,
        orderCount: orderIds.length,
        duration_ms: Date.now() - checkoutStarted,
        supplierTransferId: null,
        affiliateTransferId: null,
        phase: "scheduled",
      })

      return { orderId: primaryOrderId, status: "success", error: null }
    } catch (error) {
      await handleStripeTransferError(error, primaryOrderId, tx)
      const msg = error instanceof Error ? error.message : String(error)
      return { orderId: primaryOrderId, status: "failed", error: msg }
    }
  }

  return { orderId: null, status: "skipped", error: null }
}

/** S1: for a Stripe test event of the synchronisation types, the dunning notifier becomes a logged no-op. */
export function quietNotifyDeps(
  event: Pick<Stripe.Event, "id" | "type" | "livemode">,
  what: string,
): { notify?: () => Promise<void> } {
  return suppressStripeEventEmails(event) ? { notify: async () => logSuppressedStripeEventEmail(event, what) } : {}
}

async function dispatchStripeEvent(
  event: Stripe.Event,
  tx: Prisma.TransactionClient
): Promise<{ orderId: string | null; status: WebhookStatus; error: string | null }> {
  switch (event.type) {
    case "checkout.session.completed":
      return processCheckoutSessionCompleted(event, tx)
    case "customer.subscription.updated":
    case "customer.subscription.deleted": {
      // Both events are applied from the subscription's CURRENT state at Stripe (lib/subscription-state.ts): a delayed
      // "updated: active" arriving after "deleted" can no longer re-grant a cancelled plan, and a repeated or
      // concurrent delivery converges on the same result.
      // Serialised per subscription for the rest of this transaction: two deliveries for the same subscription can no
      // longer read Stripe in one order and write in the other (read "active" → a "deleted" reads and removes → the
      // first one re-grants).
      const { lockSubscription } = await import("@/lib/subscription-state")
      await lockSubscription(tx, (event.data.object as Stripe.Subscription).id)
      // S1: a test event updates the plans but sends no suspended / reactivated notice (lib/stripe-test-event-emails.ts).
      await applySubscriptionEventFromCurrentState(
        event,
        undefined,
        undefined,
        quietNotifyDeps(event, "subscription_notice"),
      )
      return { orderId: null, status: "success", error: null }
    }
    case "invoice.payment_failed": {
      // A subscription renewal starts the 7-day grace period (notice only: the plan itself is decided by the
      // subscription events / the grace sweep from Stripe's state). Marketplace-order invoices keep their own handler.
      const quiet = suppressStripeEventEmails(event)
      await handleSubscriptionRenewalFailed(event.data.object as Stripe.Invoice, quietNotifyDeps(event, "grace_started_notice"))
      await handleStripeInvoicePaymentFailed(event.data.object as Stripe.Invoice, { sendEmail: !quiet })
      if (quiet) logSuppressedStripeEventEmail(event, "payment_failed_emails")
      return { orderId: null, status: "success", error: null }
    }
    case "charge.refunded": {
      await handleStripeChargeRefunded(event.data.object as Stripe.Charge)
      return { orderId: null, status: "success", error: null }
    }
    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
    case "charge.dispute.funds_withdrawn":
    case "charge.dispute.funds_reinstated": {
      // Finalisation master doc, D7. Handled by the dispute's status (see lib/stripe-dispute.ts): an open dispute HOLDS
      // every payout of the charge, a lost one is applied with the refund mechanisms.
      const { processStripeDisputeEvent } = await import("@/lib/stripe-dispute")
      return processStripeDisputeEvent(event, tx)
    }
    case "checkout.session.expired": {
      const { handleStripeCheckoutSessionExpired } = await import(
        "@/lib/stripe-checkout-session-expired"
      )
      const quiet = suppressStripeEventEmails(event)
      await handleStripeCheckoutSessionExpired(event.data.object as Stripe.Checkout.Session, { sendEmail: !quiet })
      if (quiet) logSuppressedStripeEventEmail(event, "abandoned_checkout")
      return { orderId: null, status: "success", error: null }
    }
    case "payment_intent.succeeded": {
      const pi = event.data.object as Stripe.PaymentIntent
      const blindId = pi.metadata?.blindDropshipOrderId?.trim()
      if (!blindId || pi.metadata?.flow !== "blind_dropship") {
        try {
          const { triggerAutoBuyForPaymentIntent } = await import("@/lib/fulfillment/auto-buy")
          await triggerAutoBuyForPaymentIntent(pi)
        } catch (e) {
          logStripeWebhookError({
            metric: "auto_buy_payment_intent_trigger_failed",
            paymentIntentId: pi.id,
          })
          captureStripeWebhookException(e, { paymentIntentId: pi.id })
        }
        try {
          await processMarketplaceCommissionForPaymentIntent(pi)
        } catch (error) {
          await handleStripeTransferError(error, null, tx)
          return {
            orderId: null,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
          }
        }
      } else {
        const paid = Math.round(pi.amount_received ?? pi.amount ?? 0)
        const order = await tx.blindDropshipOrder.findUnique({ where: { id: blindId } })
        if (order && order.status === "pending_payment" && paid >= order.totalPaidCents - 1) {
          await tx.blindDropshipOrder.update({
            where: { id: blindId },
            data: { status: "paid" },
          })
          try {
            await createBlindDropshipPaidNotifications(blindId)
          } catch (e) {
            logStripeWebhookError({ metric: "blind_dropship_notifications_failed", blindId })
            captureStripeWebhookException(e, { blindId })
          }
          try {
            await inngest.send({ name: "blind/order.fulfill", data: { orderId: blindId } })
          } catch (e) {
            logStripeWebhookError({ metric: "blind_dropship_inngest_failed", blindId })
            captureStripeWebhookException(e, { blindId })
          }
        }
      }
      return { orderId: null, status: "success", error: null }
    }
    case "account.updated": {
      const account = event.data.object as Stripe.Account
      await autoAcceptBaseLegalOnStripeKyc(account, tx)
      if (suppressStripeEventEmails(event)) {
        logSuppressedStripeEventEmail(event, "supplier_kyc_day0")
        return { orderId: null, status: "success", error: null }
      }
      try {
        const { handleSupplierKycTransfersActive } = await import(
          "@/lib/emails/supplier-kyc-webhook"
        )
        await handleSupplierKycTransfersActive(account)
      } catch (error) {
        logStripeWebhookError({
          metric: "supplier_kyc_day0_email_failed",
          stripeAccountId: account.id,
        })
        captureStripeWebhookException(error, { stripeAccountId: account.id })
      }
      return { orderId: null, status: "success", error: null }
    }
    default:
      return { orderId: null, status: "skipped", error: null }
  }
}

export async function processStripeWebhookEvent(event: Stripe.Event): Promise<WebhookProcessResult> {
  if (event.type === "payment_intent.succeeded") {
    // Outside the DB transaction below (see helper): never let a long fulfilment expire the webhook's transaction.
    await ensureCheckoutFulfilledForPaymentIntent(event.data.object as Stripe.PaymentIntent)
  }

  if (event.type === "checkout.session.completed") {
    const session = event.data.object as Stripe.Checkout.Session
    if (session.mode === "payment" && session.payment_status === "paid") {
      if (await marketplaceCheckoutNeedsFulfillment(session.id)) {
        await ensureMarketplaceCheckoutFulfilled(session)
      } else {
        logStripeWebhookInfo({
          metric: "checkout_fulfill_skipped_already_paid",
          sessionId: session.id,
        })
      }
    }
  }

  const existing = await prisma.processedWebhook.findUnique({ where: { id: event.id } })
  if (existing && isDuplicateWebhookRecord(existing)) {
    logStripeWebhookInfo({
      level: "info",
      metric: "webhook_duplicate",
      eventId: event.id,
      type: event.type,
      orderId: existing.orderId,
    })
    return {
      orderId: existing.orderId,
      duplicate: true,
      handled: true,
      status: existing.status as WebhookStatus,
    }
  }
  if (isReplayableWebhookRecord(existing)) {
    logStripeWebhookInfo({ metric: "webhook_replay_failed_event", eventId: event.id, type: event.type })
  }

  let orderId: string | null = null
  let status: WebhookStatus = "skipped"
  let error: string | null = null

  try {
    await prisma.$transaction(
      async (tx) => {
        const race = await tx.processedWebhook.findUnique({ where: { id: event.id } })
        if (race && isDuplicateWebhookRecord(race)) {
          status = race.status as WebhookStatus
          orderId = race.orderId
          return
        }
        if (race && isReplayableWebhookRecord(race)) {
          // Replay of a previously failed event: claim the row (row lock) so two concurrent Stripe retries can not
          // both process it. The loser sees a non-"failed" status after the winner commits and treats it as a duplicate.
          const claimed = await tx.processedWebhook.updateMany({
            where: { id: event.id, status: "failed" },
            data: { status: "processing", error: null },
          })
          if (claimed.count !== 1) {
            status = "skipped"
            orderId = race.orderId
            return
          }
        }

        try {
          const outcome = await dispatchStripeEvent(event, tx)
          orderId = outcome.orderId
          status = outcome.status
          error = outcome.error
        } catch (err) {
          status = "failed"
          error = err instanceof Error ? err.message : String(err)
          await handleStripeTransferError(err, orderId, tx)
        } finally {
          // upsert: creates the row on first processing, updates the claimed "failed" row on a replay.
          await tx.processedWebhook.upsert({
            where: { id: event.id },
            create: { id: event.id, orderId, status, error },
            update: { orderId, status, error },
          })
        }
      },
      { timeout: 25_000 }
    )
  } catch (err) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? String((err as { code: string }).code)
        : ""
    if (code === "P2002") {
      logStripeWebhookInfo({ metric: "webhook_duplicate_race", eventId: event.id })
      return { orderId: null, duplicate: true, handled: true }
    }
    captureStripeWebhookException(err, { eventId: event.id, type: event.type })
    try {
      await prisma.processedWebhook.upsert({
        where: { id: event.id },
        create: {
          id: event.id,
          orderId,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        },
        update: { orderId, status: "failed", error: err instanceof Error ? err.message : String(err) },
      })
    } catch {
      // race: already recorded
    }
    return { orderId, duplicate: false, handled: true, status: "failed" }
  }

  logStripeWebhookInfo({
    level: "info",
    metric: "webhook_processed",
    eventId: event.id,
    orderId,
    status,
  })

  return { orderId, duplicate: false, handled: true, status }
}

export type SubscriptionStateDeps = {
  retrieve?: (id: string) => Promise<Stripe.Subscription>
  listByCustomer?: (customerId: string) => Promise<Stripe.Subscription[]>
  nowMs?: number
  /** Dunning notices (lib/emails/send-subscription-dunning.ts); tests replace it. */
  notify?: (n: {
    notice: "suspended" | "reactivated"
    customerId: string
    subscriptionId: string
    graceEndsAtMs: number
    invoiceUrl: string | null
  }) => Promise<void>
  /** Whether the customer currently holds a paid plan (decides the "suspended" / "reactivated" notices); tests replace it. */
  hasPaidPlan?: (customerId: string) => Promise<boolean>
  /** Grace suspension switch; default `SUBSCRIPTION_GRACE_SWEEP` (report unless exactly "apply"). */
  enforcement?: "apply" | "report" | "off"
}

/** See lib/subscription-state.ts. Exported for tests (`retrieve` / `listByCustomer` replace the Stripe calls). */
export async function applySubscriptionEventFromCurrentState(
  event: Stripe.Event,
  retrieve?: (id: string) => Promise<Stripe.Subscription>,
  listByCustomer?: (customerId: string) => Promise<Stripe.Subscription[]>,
  deps: Omit<SubscriptionStateDeps, "retrieve" | "listByCustomer"> = {},
): Promise<"grant_or_refresh" | "remove" | "suspension_held"> {
  const eventSub = event.data.object as Stripe.Subscription
  return applySubscriptionStateById({
    subscriptionId: eventSub.id,
    eventSub,
    eventId: event.id,
    eventType: event.type,
    deps: { ...deps, retrieve, listByCustomer },
  })
}

/**
 * The single place that decides a subscription's plans, from Stripe's CURRENT state (grace period included). Called by
 * the subscription webhooks and by the grace sweep (`/api/cron/subscription-grace`), always under `lockSubscription`.
 */
export async function applySubscriptionStateById(args: {
  subscriptionId: string
  /** The copy carried by the event, if any: used only to identify the plan when Stripe no longer knows the subscription. */
  eventSub?: Stripe.Subscription | null
  eventId?: string
  eventType: string
  deps?: SubscriptionStateDeps
}): Promise<"grant_or_refresh" | "remove" | "suspension_held"> {
  const deps = args.deps ?? {}
  const nowMs = deps.nowMs ?? Date.now()
  const { decideSubscriptionTransition, logSubscriptionTransition, readCurrentSubscription, otherEntitlingSubscription } =
    await import("@/lib/subscription-state")
  const { asEntitledForSync, isNonPaymentRemoval, unpaidInvoiceOf, graceEnforcementMode, isGraceSuspension } =
    await import("@/lib/subscription-grace")
  const read =
    deps.retrieve ?? ((id: string) => getStripeClient().subscriptions.retrieve(id, { expand: ["latest_invoice"] }))
  const list =
    deps.listByCustomer ??
    (async (customerId: string) => {
      const out: Stripe.Subscription[] = []
      for await (const s of getStripeClient().subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
        expand: ["data.latest_invoice"],
      })) {
        out.push(s)
      }
      return out
    })
  const current = await readCurrentSubscription(args.subscriptionId, read, nowMs)
  const transition = decideSubscriptionTransition(current)
  logSubscriptionTransition({
    eventId: args.eventId,
    eventType: args.eventType,
    subscriptionId: args.subscriptionId,
    eventStatus: args.eventSub?.status ?? null,
    current,
    transition,
  })
  const { syncRadarFromSubscription, deactivateRadarFromSubscription, subscriptionHasRadarPrice } = await import(
    "@/lib/stripe-radar"
  )
  const { syncGrowthFromSubscription, deactivateGrowthFromSubscription, subscriptionHasGrowthPrice } = await import(
    "@/lib/stripe-growth"
  )
  const { subscriptionHasProPrice } = await import("@/lib/stripe-pro")
  const notify = deps.notify ?? notifyDunning
  const customerOf = (x: Stripe.Subscription) =>
    typeof x.customer === "string" ? x.customer : (x.customer?.id ?? null)

  if (transition === "grant_or_refresh" && current.kind === "current") {
    // "Reactivated" notice: a renewal invoice is PAID now and the customer held no paid plan just before — i.e. access
    // comes back after a suspension. Never on a first subscription (billing_reason subscription_create), never on an
    // ordinary renewal (the plan was held), never twice (once granted, the plan is held). Checked BEFORE the grant.
    const paidInvoice = current.subscription.latest_invoice
    const cus = customerOf(current.subscription)
    const reactivation =
      cus &&
      current.entitlement.reason === "active" &&
      paidInvoice &&
      typeof paidInvoice !== "string" &&
      paidInvoice.status === "paid" &&
      paidInvoice.billing_reason === "subscription_cycle"
        ? !(await (deps.hasPaidPlan ?? customerHasPaidPlan)(cus).catch(() => true))
        : false
    // During the grace period the subscription is `past_due`: the plan syncs only grant on active/trialing, so they get
    // a copy marked entitled — the decision was taken from Stripe's real state just above.
    const sub = asEntitledForSync(current.subscription)
    await syncRadarFromSubscription(sub)
    await syncGrowthFromSubscription(sub)
    await syncProFromSubscriptionUpdate(sub)
    if (reactivation && cus) {
      await notify({
        notice: "reactivated",
        customerId: cus,
        subscriptionId: current.subscription.id,
        graceEndsAtMs: nowMs,
        invoiceUrl: null,
      }).catch(() => {})
    }
    return transition
  }

  // Grace suspensions are held back unless the owner switched SUBSCRIPTION_GRACE_SWEEP to "apply": the plan is left as
  // it is (kept), and the decision is only logged. `unpaid` / cancelled subscriptions are not affected by this switch.
  const enforcement = deps.enforcement ?? graceEnforcementMode(process.env.SUBSCRIPTION_GRACE_SWEEP)
  if (current.kind === "current" && isGraceSuspension(current.entitlement.reason) && enforcement !== "apply") {
    console.log("[subscription-state]", {
      eventId: args.eventId ?? null,
      subscriptionId: args.subscriptionId,
      result: "suspension_held",
      reason: current.entitlement.reason,
      enforcement,
      graceEndsAt: current.entitlement.graceEndsAtMs ? new Date(current.entitlement.graceEndsAtMs).toISOString() : null,
    })
    return "suspension_held"
  }

  // Removal uses the freshest copy available (price ids identify which plan to remove). The deactivators match a user
  // by CUSTOMER as well as by subscription id (Pro and Radar even share one stored subscription id), so an old,
  // cancelled subscription would otherwise strip the plan a customer pays for NOW through a newer one (cancel then
  // resubscribe; any late or replayed event of the old one). Before removing a plan, ask Stripe whether this customer
  // still holds another entitling subscription to it (grace included): if so, re-apply THAT one instead. A failed
  // lookup throws (webhook failed, Stripe retries): removing a paid plan on a guess is worse than acting later.
  const sub = current.kind === "current" ? current.subscription : args.eventSub
  if (!sub) return transition
  const customerId = customerOf(sub)
  const families = [
    { name: "radar", has: subscriptionHasRadarPrice, off: deactivateRadarFromSubscription, on: syncRadarFromSubscription },
    { name: "growth", has: subscriptionHasGrowthPrice, off: deactivateGrowthFromSubscription, on: syncGrowthFromSubscription },
    { name: "pro", has: subscriptionHasProPrice, off: deactivateProFromSubscription, on: syncProFromSubscriptionUpdate },
  ] as const
  const relevant = families.filter((f) => f.has(sub))
  // Listed only when this subscription carries a plan price at all (one Stripe call on a removal, none otherwise).
  const others = customerId && relevant.length > 0 ? (await list(customerId)).filter((s) => s.id !== sub.id) : []

  // "Suspended" notice: only for a NON-PAYMENT removal (never a voluntary cancellation or a dispute), and only when the
  // customer still held a paid plan just before — so a repeated delivery or the next sweep never sends it twice.
  const nonPayment = current.kind === "current" && isNonPaymentRemoval(current.entitlement.reason)
  const hadPaidPlan =
    nonPayment && customerId ? await (deps.hasPaidPlan ?? customerHasPaidPlan)(customerId).catch(() => false) : false

  let removed = false
  for (const f of families) {
    const keep = f.has(sub) ? otherEntitlingSubscription(others, f.has, nowMs) : null
    if (keep) {
      console.log("[subscription-state]", {
        eventId: args.eventId ?? null,
        subscriptionId: sub.id,
        family: f.name,
        result: "kept_by_other_subscription",
        keptBy: keep.id,
      })
      await f.on(asEntitledForSync(keep))
    } else {
      await f.off(sub)
      if (f.has(sub)) removed = true
    }
  }

  if (nonPayment && hadPaidPlan && removed && customerId && current.kind === "current") {
    const invoice = unpaidInvoiceOf(current.subscription)
    await notify({
      notice: "suspended",
      customerId,
      subscriptionId: sub.id,
      graceEndsAtMs: current.entitlement.graceEndsAtMs ?? nowMs,
      invoiceUrl: invoice?.hosted_invoice_url ?? null,
    }).catch(() => {})
  }
  return transition
}

async function customerHasPaidPlan(customerId: string): Promise<boolean> {
  const u = await prisma.user.findFirst({
    where: { stripeCustomerId: customerId },
    select: { isPro: true, radarPlan: true, growthPlan: true },
  })
  return Boolean(u && (u.isPro || (u.radarPlan && u.radarPlan !== "free") || (u.growthPlan && u.growthPlan !== "none")))
}

async function notifyDunning(n: {
  notice: "grace_started" | "suspended" | "reactivated"
  customerId: string
  subscriptionId: string
  graceEndsAtMs: number
  invoiceUrl: string | null
}): Promise<void> {
  const u = await prisma.user.findFirst({ where: { stripeCustomerId: n.customerId }, select: { email: true } })
  if (!u?.email) return
  const { sendSubscriptionDunningEmail } = await import("@/lib/emails/send-subscription-dunning")
  await sendSubscriptionDunningEmail({
    notice: n.notice,
    to: u.email,
    locale: null,
    graceEndsAtMs: n.graceEndsAtMs,
    invoiceUrl: n.invoiceUrl,
    subscriptionId: n.subscriptionId,
  })
}

/**
 * First failed renewal of a subscription invoice → "grace started" notice (access kept 7 days, pay link). Only on the
 * FIRST attempt: Stripe's automatic retries send new `invoice.payment_failed` events (new ids) with a higher
 * `attempt_count`, and a redelivery of the same event is stopped by the webhook ledger — so one notice per failure.
 * Never throws. Exported for tests.
 */
export async function handleSubscriptionRenewalFailed(
  invoice: Stripe.Invoice,
  deps: { notify?: typeof notifyDunning } = {},
): Promise<"notified" | "skipped"> {
  const { subscriptionIdOfInvoice, SUBSCRIPTION_GRACE_MS } = await import("@/lib/subscription-grace")
  const subscriptionId = subscriptionIdOfInvoice(invoice)
  if (!subscriptionId) return "skipped"
  if (invoice.billing_reason !== "subscription_cycle" || invoice.attempt_count !== 1) return "skipped"
  const customerId = typeof invoice.customer === "string" ? invoice.customer : (invoice.customer?.id ?? null)
  if (!customerId) return "skipped"
  try {
    await (deps.notify ?? notifyDunning)({
      notice: "grace_started",
      customerId,
      subscriptionId,
      graceEndsAtMs: invoice.created * 1000 + SUBSCRIPTION_GRACE_MS,
      invoiceUrl: invoice.hosted_invoice_url ?? null,
    })
    return "notified"
  } catch {
    return "skipped"
  }
}
