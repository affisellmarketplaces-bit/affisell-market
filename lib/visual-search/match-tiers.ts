/**
 * Visual search by REAL image similarity — how to present a result honestly (pure, model-agnostic).
 *
 * The old `/api/search/visual` invented "95–97 %" similarity scores. A real embedding search (POC:
 * docs/design/visual-search-real-similarity.md) returns cosine scores, and the bench shows two very different signals:
 *   - an EXACT product (the shopper's screenshot of a catalogue photo) stands out from the 2nd result → reliable;
 *   - for "something like this" the raw score says little about correctness (in-domain precision@1 75 % whatever the
 *     score threshold) → never show it as a percentage or a promise.
 * So results are shown in three tiers, never with a number:
 *   exact    → "Ce produit"            (gap rule calibrated for ≤ 1 % false exact on non-catalogue screenshots)
 *   similar  → "Produits ressemblants" (ranked, no score, with ways to refine: words, colour, category)
 *   none     → nothing close enough    (fall back to the photo-to-keywords search or ask for a few words)
 * Thresholds belong to ONE model version (re-calibrate on any model, preprocessing or index change).
 */

export type VisualMatchThresholds = {
  /** Model + preprocessing the thresholds were calibrated for. */
  model: string
  exactMinScore: number
  exactMinGap: number
  similarMinScore: number
}

/**
 * MobileNetV2 (ONNX model zoo, opset 12), 1280-d pooled features, L2-normalised, cosine; ImageNet preprocessing
 * (shorter side 256, centre crop 224). Calibrated 01/12/2026 on 3 068 catalogue photos / 300 screenshot queries /
 * 300 non-catalogue screenshots (bench: docs/design/visual-search-poc/results.json).
 */
export const MOBILENETV2_FP32_THRESHOLDS: VisualMatchThresholds = {
  model: "mobilenetv2-12/fp32/pool1280/v1",
  exactMinScore: 0.85,
  exactMinGap: 0.065,
  // 0.70 (was 0.60): with 0.60, 44 % of NON-clothing photos (a cat, a rocket, a coin…) were shown "similar" products.
  // At 0.70: 98.2 % of in-domain queries keep their results, 1.1 % of out-of-domain ones are wrongly kept
  // (docs/design/visual-search-poc/ood-calibration.json — small out-of-domain set: 19 images × 5 captures).
  similarMinScore: 0.7,
}

export type VisualMatchTier = "exact" | "similar" | "none"

export type ScoredCandidate<T> = { item: T; score: number }

/** Tier of a result list (any order); ties and non-finite scores are handled conservatively (never "exact"). */
export function visualMatchTier<T>(
  candidates: readonly ScoredCandidate<T>[],
  t: VisualMatchThresholds
): { tier: VisualMatchTier; ranked: T[] } {
  const ok = candidates.filter((c) => Number.isFinite(c.score)).sort((a, b) => b.score - a.score)
  if (ok.length === 0) return { tier: "none", ranked: [] }
  const best = ok[0].score
  const second = ok.length > 1 ? ok[1].score : -Infinity
  if (best >= t.exactMinScore && best - second >= t.exactMinGap) {
    return { tier: "exact", ranked: ok.map((c) => c.item) }
  }
  const similar = ok.filter((c) => c.score >= t.similarMinScore)
  if (similar.length === 0) return { tier: "none", ranked: [] }
  return { tier: "similar", ranked: similar.map((c) => c.item) }
}

/** Cosine similarity of two L2-normalised vectors (equal length; mismatched input → NaN, never a fake score). */
export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return Number.NaN
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

/**
 * Int8 index (scalar quantisation, 1 byte per dimension = 1.28 KB per product for 1280-d): measured with NO loss of
 * quality vs float32 in the POC (same top-1 and precision@5). `scale` = 127 / max |value| over the index.
 */
export function quantizeInt8(v: ArrayLike<number>, scale: number): Int8Array {
  const out = new Int8Array(v.length)
  for (let i = 0; i < v.length; i++) out[i] = Math.max(-127, Math.min(127, Math.round(v[i] * scale)))
  return out
}
