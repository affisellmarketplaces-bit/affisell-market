import { prisma } from "@/lib/prisma"

/** Idempotent webhook ingestion — returns false if duplicate. */
export async function recordSupplierWebhookEvent(args: {
  shopifyWebhookId: string
  topic: string
  shopDomain: string
  integrationId: string
  payload: Record<string, unknown>
}): Promise<boolean> {
  try {
    await prisma.supplierWebhookEvent.create({
      data: {
        shopifyWebhookId: args.shopifyWebhookId,
        topic: args.topic,
        shopDomain: args.shopDomain,
        integrationId: args.integrationId,
        payload: args.payload as object,
      },
    })
    return true
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg.includes("Unique constraint") || msg.includes("Unique")) return false
    throw e
  }
}

/**
 * Give the event back when its business operation FAILED (returned an error or threw), so Shopify's retry — same
 * X-Shopify-Webhook-Id — is processed instead of being answered "duplicate" and lost. A claim is only kept for an
 * event whose work completed. Never throws: a failed release is logged (the retry will then be seen as a duplicate,
 * the old behaviour), it must not hide the original error.
 */
export async function releaseSupplierWebhookEvent(shopifyWebhookId: string): Promise<void> {
  try {
    await prisma.supplierWebhookEvent.deleteMany({ where: { shopifyWebhookId } })
  } catch (e) {
    console.error("[webhook-idempotency]", { result: "release_failed", error: e instanceof Error ? e.name : "unknown" })
  }
}

/** Shopify `updated_at` (ISO 8601) → epoch ms, or null. */
export function shopifyUpdatedAtMs(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null
  const t = Date.parse(raw)
  return Number.isFinite(t) ? t : null
}
