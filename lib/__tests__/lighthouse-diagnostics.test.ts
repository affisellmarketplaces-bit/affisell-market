import { describe, expect, it } from "vitest"

// @ts-expect-error — plain ESM script module (scripts/), no type declarations
import { buildDiagnostics, diagnosticsMarkdown } from "../../scripts/lib/lighthouse-diagnostics.mjs"

const lhr = {
  audits: {
    "largest-contentful-paint-element": {
      scoreDisplayMode: "informative",
      details: {
        items: [
          { type: "table", items: [{ node: { selector: "main > div > img", nodeLabel: "Lampe", snippet: '<img src="/api/listing-card-image/abc">' } }] },
          {
            type: "table",
            items: [
              { phase: "TTFB", timing: 612.4, percent: "12%" },
              { phase: "Load Delay", timing: 1800, percent: "35%" },
              { phase: "Load Time", timing: 2100, percent: "41%" },
              { phase: "Render Delay", timing: 600, percent: "12%" },
            ],
          },
        ],
      },
    },
    "network-requests": {
      details: {
        items: [
          { url: "http://localhost:3001/api/listing-card-image/abc", resourceType: "Image", transferSize: 310 * 1024, priority: "High" },
          { url: "http://localhost:3001/_next/static/chunks/main.js", resourceType: "Script", transferSize: 220 * 1024 },
          { url: "http://localhost:3001/", resourceType: "Document", transferSize: 90 * 1024 },
        ],
      },
    },
    "resource-summary": { details: { items: [{ resourceType: "total", transferSize: 1 }, { resourceType: "image", requestCount: 9, transferSize: 900 * 1024 }] } },
    "total-byte-weight": { numericValue: 1500 * 1024 },
    "bootup-time": { details: { items: [{ url: "http://localhost:3001/_next/static/chunks/main.js", total: 900, scripting: 700 }] } },
    "mainthread-work-breakdown": { details: { items: [{ group: "scriptEvaluation", groupLabel: "Script Evaluation", duration: 1200 }] } },
    "unused-javascript": { details: { items: [{ url: "http://localhost:3001/_next/static/chunks/main.js", wastedBytes: 100 * 1024, totalBytes: 220 * 1024 }] } },
    "render-blocking-resources": { details: { items: [] } },
    "lcp-lazy-loaded": { score: 1 },
    "prioritize-lcp-image": { score: 1 },
    "uses-responsive-images": { details: { items: [{ wastedBytes: 250 * 1024 }] } },
  },
}

describe("lighthouse diagnostics", () => {
  it("extracts the LCP element, its 4 phases, the LCP image request and the heaviest requests", () => {
    const d = buildDiagnostics(lhr)
    expect(d.lcp.element.selector).toBe("main > div > img")
    expect(d.lcp.isImage).toBe(true)
    expect(d.lcp.imageRequest).toEqual({ url: "/api/listing-card-image/abc", kib: 310 })
    expect(d.lcp.phases.map((p: { ms: number }) => p.ms)).toEqual([612, 1800, 2100, 600])
    expect(d.heaviest[0]).toMatchObject({ type: "Image", kib: 310 })
    expect(d.totalKib).toBe(1500)
    expect(d.waste.imageSavings.find((s: { audit: string }) => s.audit === "uses-responsive-images").wastedKib).toBe(250)
  })

  it("an LCP element Lighthouse could not measure is reported, not hidden", () => {
    const d = buildDiagnostics({ audits: { "largest-contentful-paint-element": { scoreDisplayMode: "error", errorMessage: "RootCauses failed" } } })
    expect(d.lcp.element).toBeNull()
    expect(d.lcp.elementError).toContain("RootCauses")
    expect(diagnosticsMarkdown(d)).toContain("non mesuré")
  })

  it("markdown is a collapsible block (the PR comment stays short)", () => {
    const md = diagnosticsMarkdown(buildDiagnostics(lhr))
    expect(md.startsWith("<details>")).toBe(true)
    expect(md).toContain("| Load Delay | 1800 |")
  })
})
