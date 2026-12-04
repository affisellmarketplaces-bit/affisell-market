/**
 * W2 — buyer personal data must not be kept in `SupplierFulfillmentOrder.rawRequest` / `rawResponse` (debug copies of
 * what was sent to / answered by the supplier). Pure. The shipping address is needed to SEND the order, never to keep
 * a copy of it: the order itself (Order / shipping snapshot) remains the one place that holds it.
 *
 * Every value under a personal-data key is replaced by "[redacted]" (structure kept for debugging: which fields were
 * sent, which were empty). Country codes, product / SKU ids, quantities, prices and our own references are kept.
 * Applied at write time (`apply-place-result.ts`); rows written before stay as they are — their clean-up is a
 * production write and needs the owner's decision (docs: claude/session-b-mandat-definitif-2026-12-02.md, W2).
 */
/** A key is personal when ANY of its words is one of these (camelCase / snake_case / kebab split, digits dropped). */
const PERSONAL_WORDS = new Set([
  "name", "names", "firstname", "lastname", "fullname", "surname",
  "email", "mail", "phone", "mobile", "tel", "telephone",
  "address", "street", "line", "house", "zip", "zipcode", "postcode", "postal",
  "city", "town", "province", "region", "county", "district", "state",
  "company", "tax", "vat", "national", "cpf", "passport", "birth", "dob",
  "remark", "remarks", "note", "notes", "comment", "comments", "instructions",
])

export const REDACTED = "[redacted]"

function words(k: string): string[] {
  return k
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_\-\s.]+/)
    .map((w) => w.replace(/\d+/g, ""))
    .filter(Boolean)
}

/** Over-matches on purpose (a product `name` is redacted too): losing a debug label is cheaper than keeping a buyer's. */
export function isPersonalDataKey(key: string): boolean {
  return words(key).some((w) => PERSONAL_WORDS.has(w))
}

export function redactSupplierPayload(value: unknown, depth = 0): unknown {
  if (depth > 12) return REDACTED // pathological nesting: keep nothing rather than something unchecked
  if (Array.isArray(value)) return value.map((v) => redactSupplierPayload(v, depth + 1))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isPersonalDataKey(k)) out[k] = v === null || v === undefined || v === "" ? v : REDACTED
      else out[k] = redactSupplierPayload(v, depth + 1)
    }
    return out
  }
  if (typeof value === "string" && /[^\s@]+@[^\s@]+\.[^\s@]+/.test(value)) return REDACTED // an e-mail under any key
  return value
}
