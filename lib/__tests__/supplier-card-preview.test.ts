import { IntlMessageFormat } from "intl-messageformat"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeAll, describe, expect, it, vi } from "vitest"

import de from "@/messages/de.json"
import en from "@/messages/en.json"
import es from "@/messages/es.json"
import fr from "@/messages/fr.json"
import it_ from "@/messages/it.json"
import nl from "@/messages/nl.json"
import pl from "@/messages/pl.json"
import zh from "@/messages/zh.json"

import { CARD_TITLE_COMFORT_MAX, buildSupplierCardPreview, type CardPreviewCheck } from "@/lib/supplier-card-preview"

vi.mock("next-intl", () => ({
  useLocale: () => "fr",
  useTranslations: (namespace: string) => (key: string, vars?: Record<string, string | number>) => {
    const value = [...namespace.split("."), ...key.split(".")].reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      fr as unknown
    )
    if (typeof value !== "string") throw new Error(`missing message ${namespace}.${key}`)
    return String(new IntlMessageFormat(value, "fr").format(vars))
  },
}))
vi.mock("@/components/navigation/fast-link", () => ({
  FastLink: ({ children, ...p }: { children: unknown }) => createElement("a", p as never, children as never),
}))
vi.mock("@/components/wishlist-heart", () => ({ WishlistHeart: () => null }))

const P1 = "https://cdn.example.com/1.jpg"
const P2 = "https://cdn.example.com/2.jpg"
const P3 = "https://cdn.example.com/3.jpg"
const MP4 = "https://cdn.example.com/v.mp4"
const codes = (checks: CardPreviewCheck[]) => checks.map((c) => c.code)

describe("buildSupplierCardPreview — mirrors what the catalog will do", () => {
  it("complete listing: ready, glimpse of the other real photos, video, discount", () => {
    const r = buildSupplierCardPreview({
      name: "Lampe de bureau en laiton",
      price: "39,90",
      compareAt: "59",
      images: [P1, P2, P3],
      skuVideoUrls: [null, MP4],
    })
    expect(r.ready).toBe(true)
    expect(r.card).toMatchObject({ title: "Lampe de bureau en laiton", image: P1, price: 39.9, compareAt: 59 })
    expect(r.card.previewPhotos).toEqual([P2, P3])
    expect(r.card.previewVideo).toEqual({ url: MP4, source: "supplier" })
    expect(codes(r.checks)).toEqual(expect.arrayContaining(["glimpse_ready", "video_ready", "discount_shown"]))
    expect(r.checks.every((c) => c.severity === "ok")).toBe(true)
  })

  it("blockers first: no photo, no price, no title", () => {
    const r = buildSupplierCardPreview({ name: "  ", price: "", images: [] })
    expect(r.ready).toBe(false)
    expect(codes(r.checks).slice(0, 3).sort()).toEqual(["no_photo", "price_missing", "title_missing"])
  })

  it("one photo → the card stays still (an action to take, nothing invented)", () => {
    const r = buildSupplierCardPreview({ name: "Mug", price: 12, images: [P1] })
    expect(codes(r.checks)).toContain("single_photo")
    expect(r.card.previewPhotos).toEqual([])
  })

  it("photos still uploading or not https are reported, never shown in the glimpse", () => {
    const r = buildSupplierCardPreview({
      name: "Mug",
      price: 12,
      images: [P1, "blob:https://app/123", "http://cdn.example.com/x.jpg", P2],
    })
    expect(r.checks).toContainEqual({ code: "photos_not_ready", severity: "improve", count: 2 })
    expect(r.card.previewPhotos).toEqual([P2])
    expect(codes(r.checks)).not.toContain("single_photo")
  })

  it("video PAGE links are named by platform; other unplayable links are counted", () => {
    const r = buildSupplierCardPreview({
      name: "Mug",
      price: 12,
      images: [P1],
      skuVideoUrls: [
        "https://www.youtube.com/watch?v=x",
        "https://youtu.be/y",
        "https://www.tiktok.com/@shop/video/1",
        "http://cdn.example.com/v.mp4",
        "pas une url",
      ],
    })
    const pages = r.checks.filter((c) => c.code === "video_page_link").map((c) => (c as { host: string }).host)
    expect(pages.sort()).toEqual(["TikTok", "YouTube"])
    expect(r.checks).toContainEqual({ code: "video_not_playable", severity: "improve", count: 2 })
    expect(r.card.previewVideo).toBeNull()
  })

  it("strike-through price: same rule as the catalog (must be > price)", () => {
    expect(codes(buildSupplierCardPreview({ name: "Mug", price: 20, compareAt: 20, images: [P1] }).checks)).toContain(
      "compare_at_ignored"
    )
    const ok = buildSupplierCardPreview({ name: "Mug", price: 20, compareAt: 25, images: [P1] })
    expect(ok.checks).toContainEqual({ code: "discount_shown", severity: "ok", percent: 20 })
    expect(codes(buildSupplierCardPreview({ name: "Mug", price: 20, images: [P1] }).checks)).not.toContain(
      "compare_at_ignored"
    )
  })

  it("title: shows the buyer-facing cleaned title; flags titles that will be cut", () => {
    const shouting = buildSupplierCardPreview({ name: "🔥🔥 LAMPE DE BUREAU LAITON 🔥🔥", price: 10, images: [P1] })
    const cleaned = shouting.checks.find((c) => c.code === "title_cleaned") as { shown: string } | undefined
    expect(cleaned).toBeDefined()
    expect(cleaned!.shown).not.toMatch(/🔥/)
    expect(shouting.card.title).toBe(cleaned!.shown)
    const long = buildSupplierCardPreview({ name: "Lampe ".repeat(20).trim(), price: 10, images: [P1] })
    const flagged = long.checks.find((c) => c.code === "title_long") as { length: number } | undefined
    if (long.card.title.length > CARD_TITLE_COMFORT_MAX) expect(flagged?.length).toBe(long.card.title.length)
  })

  it("is pure: the input is never modified", () => {
    const input = { name: "Mug", price: "12", images: [P2, P1], skuVideoUrls: [MP4] }
    const snapshot = JSON.stringify(input)
    buildSupplierCardPreview(input)
    expect(JSON.stringify(input)).toBe(snapshot)
  })
})

describe("i18n — every check renders in the 8 locales with the real ICU engine", () => {
  const all = { de, en, es, fr, it: it_, nl, pl, zh }
  const samples: Record<string, Record<string, string | number>> = {
    photos_not_ready: { count: 2 },
    glimpse_ready: { count: 3 },
    video_page_link: { host: "YouTube" },
    video_not_playable: { count: 1 },
    title_cleaned: { shown: "Lampe de bureau" },
    title_long: { length: 90 },
    discount_shown: { percent: 20 },
  }
  it.each(Object.entries(all))("%s", (loc, messages) => {
    const cp = (messages as unknown as { supplier: { cardPreview: Record<string, unknown> } }).supplier.cardPreview
    const checks = cp.checks as Record<string, string>
    const expected = [
      "no_photo",
      "price_missing",
      "title_missing",
      "photos_not_ready",
      "single_photo",
      "glimpse_ready",
      "video_page_link",
      "video_not_playable",
      "video_ready",
      "title_cleaned",
      "title_long",
      "compare_at_ignored",
      "discount_shown",
    ]
    expect(Object.keys(checks).sort()).toEqual([...expected].sort())
    for (const key of expected) {
      const out = String(new IntlMessageFormat(checks[key], loc).format(samples[key] ?? {}))
      for (const v of Object.values(samples[key] ?? {})) expect(out).toContain(String(v))
      expect(out).not.toMatch(/[{}]/)
    }
    for (const key of ["title", "subtitle", "statusReady", "statusIncomplete", "titlePlaceholder", "note"]) {
      expect(typeof cp[key]).toBe("string")
    }
    expect(String(new IntlMessageFormat(cp.improveCount as string, loc).format({ count: 2 }))).toContain("2")
  })
})

let Preview: typeof import("@/components/supplier/supplier-living-card-preview").SupplierLivingCardPreview
beforeAll(async () => {
  ;({ SupplierLivingCardPreview: Preview } = await import("@/components/supplier/supplier-living-card-preview"))
}, 60_000)

describe("SupplierLivingCardPreview — server markup", () => {
  it("renders the REAL buyer card (customer mode) with the living preview armed, and the checks", () => {
    const html = renderToStaticMarkup(
      createElement(Preview, {
        input: { name: "Lampe de bureau", price: 39, images: [P1, P2], skuVideoUrls: ["https://youtu.be/x"] },
      })
    )
    expect(html).toContain('data-product-card-mode="customer"')
    expect(html).toContain('data-card-glimpse-state="idle"')
    expect(html).toContain('data-check="video_page_link"')
    expect(html).toContain("YouTube")
    expect(html).toContain('data-check="glimpse_ready"')
    expect(html).not.toContain("<video")
    expect(html.replace(/&#x27;/g, "'")).toContain(fr.supplier.cardPreview.note)
  })

  it("drawer variant is collapsed by default (never covers the form)", () => {
    const html = renderToStaticMarkup(
      createElement(Preview, { input: { name: "Mug", price: 9, images: [P1] }, variant: "drawer" })
    )
    expect(html.startsWith("<details")).toBe(true)
    expect(html).not.toContain("<details open")
  })
})
