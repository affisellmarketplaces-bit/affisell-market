/**
 * Source versions for ordering, PER PROVIDER — never one universal timestamp. Pure.
 *
 * A version is only usable when the provider documents what it means. Otherwise we return `null` and the event is
 * applied in arrival order (or the handler re-reads the current state from the provider):
 *
 *  - shopify `products/update`, `inventory_levels/update`: the RESOURCE's `updated_at` (ISO 8601 WITH a UTC offset).
 *    Without an explicit offset → null (never guess a timezone). Two updates in the same second are EQUAL → the later
 *    one is not applied by the version check (Shopify resolution is one second) — the handler must refetch for those
 *    topics if it needs the latest state (inventory already does).
 *  - autods: no timestamp in the payload; the fulfilment STAGE is a monotonic rank (DELIVERED > SHIPPED > earlier).
 *    Equal rank = same stage: a tracking correction must still apply → callers use the rank with `>=`, not this table.
 *  - stripe: `event.created` is NOT an ordering key (Stripe documents that events can arrive out of order and that
 *    several events can share a second) → null; the code re-reads the object (`subscriptions.retrieve`, …).
 *  - anything else → null.
 */
export type SourceVersion = { kind: "timestamp_ms" | "sequence" | "rank"; value: string }

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/

export function shopifyResourceVersion(updatedAt: unknown): SourceVersion | null {
  if (typeof updatedAt !== "string" || !ISO_WITH_OFFSET.test(updatedAt.trim())) return null
  const ms = Date.parse(updatedAt.trim())
  return Number.isFinite(ms) ? { kind: "timestamp_ms", value: String(ms) } : null
}

export function autodsStageRank(status: unknown): SourceVersion | null {
  const s = typeof status === "string" ? status.trim().toUpperCase() : ""
  if (!s) return null
  return { kind: "rank", value: s === "DELIVERED" ? "3" : s === "SHIPPED" ? "2" : "1" }
}

/** Integer sequence numbers only (e.g. a partner's monotonic event counter); anything else → null. */
export function sequenceVersion(raw: unknown): SourceVersion | null {
  const s = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : ""
  return /^\d{1,30}$/.test(s) ? { kind: "sequence", value: s.replace(/^0+(?=\d)/, "") } : null
}

export function sourceVersionFor(provider: string, topic: string, payload: Record<string, unknown>): SourceVersion | null {
  switch (provider) {
    case "shopify":
      return topic === "products/update" || topic === "inventory_levels/update" ? shopifyResourceVersion(payload.updated_at) : null
    case "autods":
      return autodsStageRank(payload.status)
    case "stripe":
      return null
    default:
      return null
  }
}
