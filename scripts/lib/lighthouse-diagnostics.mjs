/**
 * Lighthouse diagnostics — what MAKES the numbers, not just the numbers.
 *
 * Pure (no fs): takes a Lighthouse result (LHR JSON) and returns the facts needed to act on a slow page:
 * the LCP element and the 4 phases of its time, the heaviest requests, what blocks the main thread,
 * unused JavaScript, render-blocking resources and weight per resource type.
 * Used by `scripts/lighthouse-ci-summary.mjs` (PR comment + CI log) so every PR shows its LCP story.
 */

const KIB = 1024

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null
}

function shortUrl(u) {
  if (typeof u !== "string") return "—"
  try {
    const url = new URL(u)
    const path = url.pathname.length > 60 ? `…${url.pathname.slice(-57)}` : url.pathname
    return url.host.startsWith("localhost") || url.host.startsWith("127.") ? path : `${url.host}${path}`
  } catch {
    return u.slice(0, 70)
  }
}

function items(lhr, id) {
  const d = lhr?.audits?.[id]?.details
  return Array.isArray(d?.items) ? d.items : []
}

/** LCP element + phases (Lighthouse ≥ 11: `largest-contentful-paint-element` has two tables: element, phases). */
export function lcpStory(lhr) {
  const tables = items(lhr, "largest-contentful-paint-element")
  let node = null
  let phases = []
  for (const t of tables) {
    if (Array.isArray(t?.items) && t.items[0]?.node) node = t.items[0].node
    else if (Array.isArray(t?.items) && t.items.some((r) => "phase" in r)) phases = t.items
    else if (t?.node) node = t.node
  }
  const lcpRequest = items(lhr, "network-requests").find(
    (r) => r?.resourceType === "Image" && node?.snippet && typeof r.url === "string" && node.snippet.includes(new URL(r.url, "http://x").pathname)
  )
  const elementAudit = lhr?.audits?.["largest-contentful-paint-element"]
  return {
    elementError: elementAudit?.scoreDisplayMode === "error" ? String(elementAudit.errorMessage ?? "error").slice(0, 160) : null,
    element: node ? { label: node.nodeLabel ?? null, selector: node.selector ?? null, snippet: (node.snippet ?? "").slice(0, 220) } : null,
    phases: phases.map((p) => ({ phase: p.phase, ms: Math.round(num(p.timing) ?? 0), percent: p.percent ?? null })),
    isImage: Boolean(node?.snippet?.startsWith("<img")),
    imageRequest: lcpRequest ? { url: shortUrl(lcpRequest.url), kib: Math.round((num(lcpRequest.transferSize) ?? 0) / KIB) } : null,
    lazyLoaded: lhr?.audits?.["lcp-lazy-loaded"]?.score === 0,
    prioritizeHint: lhr?.audits?.["prioritize-lcp-image"]?.score === 0,
  }
}

export function heaviestRequests(lhr, n = 10) {
  return items(lhr, "network-requests")
    .filter((r) => num(r.transferSize) != null)
    .sort((a, b) => b.transferSize - a.transferSize)
    .slice(0, n)
    .map((r) => ({ type: r.resourceType ?? "?", kib: Math.round(r.transferSize / KIB), url: shortUrl(r.url), priority: r.priority ?? null }))
}

/** First requests in start order (CI log only): when the LCP resource is discovered and what competes with it. */
export function waterfall(lhr, n = 40) {
  return items(lhr, "network-requests")
    .filter((r) => num(r.networkRequestTime) != null || num(r.startTime) != null)
    .map((r) => ({
      start: Math.round(num(r.networkRequestTime) ?? num(r.startTime) ?? 0),
      end: Math.round(num(r.networkEndTime) ?? num(r.endTime) ?? 0),
      type: r.resourceType ?? "?",
      priority: r.priority ?? null,
      kib: Math.round((num(r.transferSize) ?? 0) / KIB),
      url: shortUrl(r.url),
    }))
    .sort((a, b) => a.start - b.start)
    .slice(0, n)
}

export function weightByType(lhr) {
  return items(lhr, "resource-summary")
    .filter((r) => num(r.transferSize) && r.resourceType !== "total")
    .map((r) => ({ type: r.resourceType, requests: r.requestCount ?? null, kib: Math.round(r.transferSize / KIB) }))
    .sort((a, b) => b.kib - a.kib)
}

export function mainThread(lhr, n = 6) {
  const byGroup = items(lhr, "mainthread-work-breakdown").map((r) => ({ group: r.groupLabel ?? r.group, ms: Math.round(num(r.duration) ?? 0) }))
  const scripts = items(lhr, "bootup-time")
    .slice(0, n)
    .map((r) => ({ url: shortUrl(r.url), totalMs: Math.round(num(r.total) ?? 0), scriptingMs: Math.round(num(r.scripting) ?? 0) }))
  return { byGroup: byGroup.slice(0, n), scripts }
}

export function waste(lhr, n = 6) {
  const unusedJs = items(lhr, "unused-javascript")
    .slice(0, n)
    .map((r) => ({ url: shortUrl(r.url), wastedKib: Math.round((num(r.wastedBytes) ?? 0) / KIB), totalKib: Math.round((num(r.totalBytes) ?? 0) / KIB) }))
  const renderBlocking = items(lhr, "render-blocking-resources").map((r) => ({ url: shortUrl(r.url), kib: Math.round((num(r.totalBytes) ?? 0) / KIB), wastedMs: Math.round(num(r.wastedMs) ?? 0) }))
  const imageSavings = ["uses-responsive-images", "modern-image-formats", "offscreen-images", "uses-optimized-images"].map((id) => ({
    audit: id,
    wastedKib: Math.round(items(lhr, id).reduce((s, r) => s + (num(r.wastedBytes) ?? 0), 0) / KIB),
  }))
  return { unusedJs, renderBlocking, imageSavings }
}

export function buildDiagnostics(lhr) {
  return {
    lcp: lcpStory(lhr),
    totalKib: Math.round((num(lhr?.audits?.["total-byte-weight"]?.numericValue) ?? 0) / KIB),
    weightByType: weightByType(lhr),
    heaviest: heaviestRequests(lhr),
    mainThread: mainThread(lhr),
    waste: waste(lhr),
  }
}

/** Collapsible markdown block for the PR comment. */
export function diagnosticsMarkdown(d) {
  const L = []
  L.push("<details><summary>Diagnostic LCP et poids</summary>", "")
  if (d.lcp.elementError) L.push(`**Élément LCP** : non mesuré (${d.lcp.elementError})`)
  if (d.lcp.element) {
    L.push(`**Élément LCP** : \`${d.lcp.element.selector ?? "?"}\` — ${d.lcp.isImage ? "image" : "texte/bloc"}${d.lcp.imageRequest ? ` (${d.lcp.imageRequest.kib} KiB)` : ""}${d.lcp.lazyLoaded ? " — ⚠️ chargé en lazy" : ""}`)
  }
  if (d.lcp.phases.length) {
    L.push("", "| Phase LCP | ms |", "| --- | --- |", ...d.lcp.phases.map((p) => `| ${p.phase} | ${p.ms} |`))
  }
  L.push("", `**Poids total** : ${d.totalKib} KiB`, "", "| Type | Requêtes | KiB |", "| --- | --- | --- |", ...d.weightByType.map((w) => `| ${w.type} | ${w.requests ?? "—"} | ${w.kib} |`))
  L.push("", "| Plus lourdes requêtes | Type | KiB |", "| --- | --- | --- |", ...d.heaviest.map((r) => `| \`${r.url}\` | ${r.type} | ${r.kib} |`))
  if (d.mainThread.scripts.length) {
    L.push("", "| Scripts (thread principal) | total ms | script ms |", "| --- | --- | --- |", ...d.mainThread.scripts.map((s) => `| \`${s.url}\` | ${s.totalMs} | ${s.scriptingMs} |`))
  }
  if (d.waste.unusedJs.length) {
    L.push("", "| JS inutilisé | gaspillé KiB / total |", "| --- | --- |", ...d.waste.unusedJs.map((u) => `| \`${u.url}\` | ${u.wastedKib} / ${u.totalKib} |`))
  }
  if (d.waste.renderBlocking.length) {
    L.push("", "| Bloquant le rendu | KiB | ms |", "| --- | --- | --- |", ...d.waste.renderBlocking.map((r) => `| \`${r.url}\` | ${r.kib} | ${r.wastedMs} |`))
  }
  const img = d.waste.imageSavings.filter((s) => s.wastedKib > 0)
  if (img.length) L.push("", `**Images (économies possibles)** : ${img.map((s) => `${s.audit} ${s.wastedKib} KiB`).join(" · ")}`)
  L.push("", "</details>")
  return L.join("\n")
}
