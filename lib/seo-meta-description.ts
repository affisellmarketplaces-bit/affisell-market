/**
 * Turns merchant text into a search-result snippet (`<meta name="description">`).
 *
 * The storefront pages used to send `text.slice(0, 160)` as is, which:
 * - kept line breaks and runs of spaces (plain-text bodies are written with blank lines between paragraphs);
 * - cut in the middle of a word, or of a surrogate pair (an emoji became a broken character);
 * - with `description?.slice(0, 160) ?? fallback`, sent an EMPTY description when the merchant cleared the field
 *   (`""` is not nullish), so the fallback never applied.
 *
 * Pure, no locale assumptions: whitespace is collapsed, the cut falls on the last word boundary that leaves at least
 * 60 % of the budget (otherwise a hard cut on a code point), and "…" marks a cut. CJK text has no spaces, so it is cut
 * on a code point, which is correct for those scripts.
 */
export const META_DESCRIPTION_MAX = 160

export function toMetaDescription(text: string | null | undefined, max: number = META_DESCRIPTION_MAX): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim()
  if (!clean) return ""
  const chars = Array.from(clean) // code points: never split an emoji / surrogate pair
  if (chars.length <= max) return clean
  const budget = Math.max(1, max - 1) // room for "…"
  const head = chars.slice(0, budget).join("")
  const lastSpace = head.lastIndexOf(" ")
  const cut = lastSpace >= Math.floor(budget * 0.6) ? head.slice(0, lastSpace) : head
  return `${cut.replace(/[\s,;:.\-–—]+$/u, "")}…`
}

/** First non-empty candidate, as a snippet. `undefined` only when every candidate is empty. */
export function pickMetaDescription(...candidates: Array<string | null | undefined>): string | undefined {
  for (const c of candidates) {
    const d = toMetaDescription(c)
    if (d) return d
  }
  return undefined
}
