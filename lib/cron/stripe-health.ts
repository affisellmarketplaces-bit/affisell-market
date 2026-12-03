import { formatOrderNumber } from "@/lib/admin/orders/list-query"
import { stripeConnectDashboardUrl } from "@/lib/admin/stripe-health/stripe-dashboard-url"
import { DISPUTE_HOLD_ID_PREFIX } from "@/lib/orders/dispute-hold.server"
import { opsWebhookAlert } from "@/lib/ops-webhook"
import { getStripeClient } from "@/lib/stripe"
import {
  checkEndpointSubscription,
  STRIPE_WEBHOOK_MONEY_CRITICAL_EVENTS,
  type WebhookEndpointLike,
} from "@/lib/stripe-webhook-required-events"
import { prisma } from "@/lib/prisma"

const MS_PER_HOUR = 3_600_000

export type StuckStripeOrder = {
  orderId: string
  orderNumber: string
  customerEmail: string
  totalCents: number
  createdAt: Date
  paymentSettlementStatus: string
  webhookStatus: string | null
  webhookError: string | null
}

export async function findStuckStripeHealthOrders(
  olderThanHours = 1
): Promise<StuckStripeOrder[]> {
  const cutoff = new Date(Date.now() - olderThanHours * MS_PER_HOUR)
  const lookback = new Date(Date.now() - 30 * 24 * MS_PER_HOUR)

  const orders = await prisma.order.findMany({
    where: {
      status: "paid",
      paymentSettlementStatus: { not: "SETTLED" },
      createdAt: { gte: lookback, lte: cutoff },
      NOT: { stripeSessionId: { startsWith: "pending_" } },
    },
    select: {
      id: true,
      customerEmail: true,
      totalCents: true,
      sellingPriceCents: true,
      createdAt: true,
      paymentSettlementStatus: true,
      affiliateStripeAccountId: true,
      supplier: { select: { stripeAccountId: true } },
      affiliate: { select: { stripeAccountId: true } },
    },
    take: 100,
  })

  if (orders.length === 0) return []

  const orderIds = orders.map((o) => o.id)
  const successWebhooks = await prisma.processedWebhook.findMany({
    where: { orderId: { in: orderIds }, status: "success" },
    select: { orderId: true },
  })
  const successOrderIds = new Set(
    successWebhooks.map((w) => w.orderId).filter((id): id is string => Boolean(id))
  )

  const latestWebhooks = await prisma.processedWebhook.findMany({
    // Stripe EVENT rows only: the dispute ledger shares the `orderId` column and must not become the "latest webhook".
    where: { orderId: { in: orderIds }, NOT: { id: { startsWith: DISPUTE_HOLD_ID_PREFIX } } },
    orderBy: { createdAt: "desc" },
  })
  const latestByOrder = new Map<string, (typeof latestWebhooks)[number]>()
  for (const w of latestWebhooks) {
    if (w.orderId && !latestByOrder.has(w.orderId)) latestByOrder.set(w.orderId, w)
  }

  const stuck: StuckStripeOrder[] = []

  for (const order of orders) {
    if (successOrderIds.has(order.id)) continue

    const latest = latestByOrder.get(order.id)
    stuck.push({
      orderId: order.id,
      orderNumber: formatOrderNumber(order.id),
      customerEmail: order.customerEmail,
      totalCents: order.totalCents ?? order.sellingPriceCents,
      createdAt: order.createdAt,
      paymentSettlementStatus: order.paymentSettlementStatus,
      webhookStatus: latest?.status ?? null,
      webhookError: latest?.error ?? null,
    })
  }

  return stuck
}

export function formatStuckStripeHealthSlackMessage(orders: StuckStripeOrder[]): string {
  const lines = orders.slice(0, 20).map((o) => {
    const acct =
      o.webhookError?.match(/\b(acct_[a-zA-Z0-9]+)\b/)?.[1] ??
      null
    const dash = acct ? stripeConnectDashboardUrl(acct) : null
    return [
      `• *#${o.orderNumber}* (${o.orderId})`,
      `  paid ${(o.totalCents / 100).toFixed(2)}€ — settlement: ${o.paymentSettlementStatus}`,
      `  webhook: ${o.webhookStatus ?? "none"}${o.webhookError ? ` — ${o.webhookError.slice(0, 120)}` : ""}`,
      dash ? `  <${dash}|Stripe account>` : null,
    ]
      .filter(Boolean)
      .join("\n")
  })

  return [
    `:warning: *Stripe health* — ${orders.length} commande(s) payée(s) >1h sans webhook \`success\``,
    "",
    ...lines,
    orders.length > 20 ? `\n… et ${orders.length - 20} autres` : "",
  ].join("\n")
}

export type WebhookSubscriptionHealth = {
  /** Enabled endpoints that deliver to Affisell's own webhook route. */
  endpoints: number
  /** Money-critical events (refunds, disputes, payment) that NO enabled endpoint of ours receives. */
  missingMoneyCritical: string[]
  error: string | null
}

/**
 * Incident 03/12/2026: the only enabled endpoint was subscribed to 2 events, so every refund and dispute was missed
 * for months without anyone noticing. A money-critical event that no enabled endpoint of ours receives is now an
 * hourly ops alert. Read-only at Stripe (`webhookEndpoints.list`).
 */
export async function checkWebhookSubscriptionHealth(
  stripe: { webhookEndpoints: { list(p: { limit: number }): AsyncIterable<WebhookEndpointLike> } },
): Promise<WebhookSubscriptionHealth> {
  try {
    const ours: WebhookEndpointLike[] = []
    for await (const e of stripe.webhookEndpoints.list({ limit: 100 })) {
      if ((e.status ?? "enabled") === "enabled" && /\/api\/webhooks\/stripe\/?$/.test(new URL(e.url).pathname)) ours.push(e)
    }
    const received = new Set<string>()
    for (const e of ours) {
      const c = checkEndpointSubscription(e)
      for (const ev of STRIPE_WEBHOOK_MONEY_CRITICAL_EVENTS) if (!c.missingMoneyCritical.includes(ev)) received.add(ev)
    }
    const missingMoneyCritical = STRIPE_WEBHOOK_MONEY_CRITICAL_EVENTS.filter((ev) => !received.has(ev))
    return { endpoints: ours.length, missingMoneyCritical, error: null }
  } catch (err) {
    return { endpoints: 0, missingMoneyCritical: [], error: err instanceof Error ? err.name : "error" }
  }
}

export async function runStripeHealthCron(options?: {
  olderThanHours?: number
  stripe?: Parameters<typeof checkWebhookSubscriptionHealth>[0]
}) {
  const stripe = options?.stripe ?? (getStripeClient() as unknown as Parameters<typeof checkWebhookSubscriptionHealth>[0])
  const webhooks = await checkWebhookSubscriptionHealth(stripe)
  if (webhooks.error || webhooks.endpoints === 0 || webhooks.missingMoneyCritical.length > 0) {
    await opsWebhookAlert(
      webhooks.error
        ? `:rotating_light: *Stripe webhooks* — impossible de lire la configuration des endpoints (${webhooks.error}).`
        : webhooks.endpoints === 0
          ? ":rotating_light: *Stripe webhooks* — aucun endpoint actif ne livre à /api/webhooks/stripe : paiements, remboursements et litiges ne sont plus reçus."
          : `:rotating_light: *Stripe webhooks* — événements d'argent non reçus : ${webhooks.missingMoneyCritical.join(", ")}. Remboursements / litiges non enregistrés tant que ce n'est pas corrigé (le réconciliateur /api/cron/reconcile-refunds les rattrape en mode apply).`,
    )
  }

  const stuck = await findStuckStripeHealthOrders(options?.olderThanHours ?? 1)
  if (stuck.length === 0) {
    return { ok: true, alerted: false, stuckCount: 0, webhooks }
  }

  const text = formatStuckStripeHealthSlackMessage(stuck)
  await opsWebhookAlert(text)

  return { ok: true, alerted: true, stuckCount: stuck.length, orderIds: stuck.map((o) => o.orderId), webhooks }
}
