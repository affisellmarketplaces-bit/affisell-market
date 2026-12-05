/**
 * Robustness of the buyer journey when a supplier channel is closed (#77, founder decisions 2026-12-02).
 *
 * Scenarios: AutoDS channel closed · channel reopened · availability unknown · server error · listing hidden from
 * discovery but reachable directly · mixed cart with one unpayable line · paid order with a supplier check · paid
 * order without tracking for 4 days · the eight locales.
 *
 * The server answers are modelled on the REAL contracts of #35/#76 (read on `security/supplier-purchase-money-fence`):
 *   - advisory `GET /api/checkout/deliverability?ids=` → `{ unavailableProductIds: string[] }` (listing ids);
 *   - payment refusal `409 { error: "PRODUCT_TEMPORARILY_UNAVAILABLE", code: "checkout_deliverability_refused",
 *     message: <French text>, unavailableProductIds, reasons }`.
 */
import fs from "node:fs"
import path from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const addToBuyerCart = vi.fn()
const navigate = vi.fn()
vi.mock("@/lib/cart-add-client", () => ({ addToBuyerCart: (...a: unknown[]) => addToBuyerCart(...a) }))
vi.mock("@/lib/client-navigate.client", () => ({ clientNavigateOrAssign: (...a: unknown[]) => navigate(...a) }))

import { buyNowFeedbackKey } from "@/lib/commerce/buy-now-feedback"
import { buyerOrderSituation, PREPARING_LONG_AFTER_DAYS } from "@/lib/commerce/buyer-order-situation"
import { checkoutRefusalKind, refusalIsRetryable } from "@/lib/commerce/checkout-error"
import {
  discoveryExclusion,
  setDiscoveryExclusionProvider,
  withDiscoveryExclusion,
  withDiscoveryProductExclusion,
} from "@/lib/commerce/discovery-listing-where"
import {
  clearListingPurchasabilityMemo,
  purchasabilityFromAdvisory,
  purchasableStock,
  readListingPurchasability,
} from "@/lib/commerce/listing-purchasability"
import { buyNowWithoutLogin } from "@/lib/guest-buy-now-client"

const ROOT = path.resolve(__dirname, "../..")
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8")

/** The exact refusal body of #35/#76 (deliverabilityRefusalBody). */
const refusal409 = (ids: string[]) => ({
  error: "PRODUCT_TEMPORARILY_UNAVAILABLE",
  code: "checkout_deliverability_refused",
  message: "Un ou plusieurs produits ne peuvent pas être livrés pour le moment. Retirez-les du panier pour continuer.",
  unavailableProductIds: ids,
  reasons: ids.map((productId) => ({ productId, reason: "supplier_channel_closed" })),
})

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>
function installFetch(routes: { checkout?: Route; deliverability?: Route }) {
  const f = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith("/api/checkout/deliverability")) {
      return routes.deliverability ? routes.deliverability(url, init) : new Response("", { status: 404 })
    }
    if (url === "/api/checkout") return routes.checkout ? routes.checkout(url, init) : new Response("", { status: 500 })
    throw new Error(`unexpected fetch ${url}`)
  })
  vi.stubGlobal("fetch", f)
  return f
}

const META = { productId: "lst_autods", title: "Lampe", imageUrl: "https://cdn.example/x.jpg", sellerName: "Boutique" }

beforeEach(() => {
  clearListingPurchasabilityMemo()
  addToBuyerCart.mockReset().mockResolvedValue({ ok: true, mode: "server" })
  navigate.mockReset()
})
afterEach(() => {
  vi.unstubAllGlobals()
  setDiscoveryExclusionProvider(() => null)
})

describe("AutoDS channel CLOSED", () => {
  it("the product page learns it before any click: buttons see stock 0, label 'temporarily unavailable'", async () => {
    installFetch({ deliverability: () => Response.json({ unavailableProductIds: ["lst_autods"] }) })
    const p = await readListingPurchasability("lst_autods")
    expect(p).toBe("temporarily_unavailable")
    expect(purchasableStock(12, p)).toBe(0) // every buy button (dock, mobile bar, inline bar) is disabled on stock ≤ 0
  })

  it("a buy that races the advisory is refused by the server, NOT put in the cart, and reported", async () => {
    // Advisory not answered yet on the page (unknown) → the shopper taps "Buy" → 409 from the payment gate.
    const f = installFetch({
      checkout: () => Response.json(refusal409(["lst_autods"]), { status: 409 }),
      deliverability: () => Response.json({ unavailableProductIds: ["lst_autods"] }),
    })
    const outcome = await buyNowWithoutLogin({ productId: "lst_autods", qty: 1 }, META)
    expect(outcome).toEqual({ kind: "temporarily_unavailable" })
    expect(addToBuyerCart).not.toHaveBeenCalled() // before: added to the cart, then /cart?checkout=1 → refused again
    expect(navigate).not.toHaveBeenCalled()
    expect(f.mock.calls.filter(([u]) => String(u).startsWith("/api/checkout/deliverability"))).toHaveLength(0) // the code sufficed
    expect(buyNowFeedbackKey(outcome)).toBe("productTemporarilyUnavailable")
  })

  it("when the client lost the code (#35's fast-checkout passes the French text, contract A2), the advisory decides", async () => {
    const f = installFetch({
      checkout: () => Response.json({ error: "checkout_failed" }, { status: 409 }),
      deliverability: () => Response.json({ unavailableProductIds: ["lst_autods"] }),
    })
    expect(await buyNowWithoutLogin({ productId: "lst_autods", qty: 1 }, META)).toEqual({ kind: "temporarily_unavailable" })
    expect(addToBuyerCart).not.toHaveBeenCalled()
    expect(f.mock.calls.some(([u]) => String(u).startsWith("/api/checkout/deliverability"))).toBe(true)
  })

  it("the refusal is read as 'remove the item', never 'try again'", () => {
    const kind = checkoutRefusalKind(409, refusal409(["lst_autods"]))
    expect(kind).toBe("temporarily_unavailable")
    expect(refusalIsRetryable(kind)).toBe(false)
  })
})

describe("MOBILE and DESKTOP — every buy button of the product page follows the same stock", () => {
  // An unpayable listing reaches the buttons as availableStock = 0 (purchasableStock). Each surface must disable on it.
  it("desktop dock: add-to-cart and buy-now", () => {
    const dock = read("app/marketplace/[id]/components/ListingPurchaseDock.tsx")
    expect(dock).toMatch(/disabled=\{cartBusy \|\| availableStock <= 0/)
    expect(dock).toMatch(/disabled=\{buyBusy \|\| availableStock <= 0/)
  })

  it.each(["app/marketplace/[id]/marketplace-listing-detail.tsx", "app/marketplace/[id]/components/ListingGalleryColumn.tsx"])(
    "mobile buy bar in %s: both actions disabled on stock 0",
    (file) => {
      const src = read(file)
      const bars = src.split("<MobilePdpPersistentBuyBar").slice(1).map((b) => b.split("/>")[0])
      expect(bars.length).toBeGreaterThan(0)
      for (const bar of bars) {
        expect(bar).toMatch(/buyDisabled=\{[^}]*availableStock <= 0/)
        expect(bar).toMatch(/cartDisabled=\{[^}]*availableStock <= 0/)
      }
    }
  )
})

describe("channel REOPENED", () => {
  it("the page follows within the memo window (60 s), and a refused buy re-reads immediately", async () => {
    let closed = true
    installFetch({ deliverability: () => Response.json({ unavailableProductIds: closed ? ["lst_autods"] : [] }) })
    expect(await readListingPurchasability("lst_autods", fetch, 0)).toBe("temporarily_unavailable")
    closed = false
    expect(await readListingPurchasability("lst_autods", fetch, 30_000)).toBe("temporarily_unavailable") // memo
    expect(await readListingPurchasability("lst_autods", fetch, 61_000)).toBe("payable")
    closed = true
    expect(await readListingPurchasability("lst_autods", fetch, 62_000, { fresh: true })).toBe("temporarily_unavailable")
  })

  it("once payable, the buy goes to payment normally", async () => {
    const assign = vi.fn()
    vi.stubGlobal("window", { location: { assign } })
    installFetch({ checkout: () => Response.json({ url: "https://checkout.stripe.com/c/pay/x" }) })
    expect(await buyNowWithoutLogin({ productId: "lst_autods", qty: 1 }, META)).toBe("stripe")
    expect(assign).toHaveBeenCalledWith("https://checkout.stripe.com/c/pay/x")
  })
})

describe("availability UNKNOWN (advisory missing before #35, timeout, unreadable)", () => {
  it.each([
    ["route absent (404)", () => new Response("", { status: 404 })],
    ["server error (500)", () => new Response("", { status: 500 })],
    ["HTML instead of JSON", () => new Response("<html>", { status: 200 })],
    ["wrong shape", () => Response.json({ unavailableProductIds: "lst_autods" })],
  ])("%s → unknown: the page stays as before, never a false 'unavailable'", async (_label, answer) => {
    installFetch({ deliverability: answer })
    const p = await readListingPurchasability("lst_autods")
    expect(p).toBe("unknown")
    expect(purchasableStock(3, p)).toBe(3)
  })

  it("a generic refusal with an unknown advisory keeps the previous behaviour (cart fallback)", async () => {
    installFetch({ checkout: () => Response.json({ error: "checkout_failed" }, { status: 400 }) })
    expect(await buyNowWithoutLogin({ productId: "lst_x", qty: 1 }, { ...META, productId: "lst_x" })).toBe("cart")
    expect(navigate).toHaveBeenCalledWith("/cart?checkout=1")
  })

  it("a hung advisory is abandoned after 4 s (fake timers) → unknown", async () => {
    vi.useFakeTimers()
    try {
      installFetch({
        deliverability: (_u, init) =>
          new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
          ),
      })
      const pending = readListingPurchasability("lst_slow")
      await vi.advanceTimersByTimeAsync(4_001)
      expect(await pending).toBe("unknown")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("SERVER ERROR at payment", () => {
  it("5xx and network failures are retryable and say 'you have not been charged — try again'", async () => {
    expect(checkoutRefusalKind(502, {})).toBe("payment_unavailable")
    expect(refusalIsRetryable("payment_unavailable")).toBe(true)
    installFetch({ checkout: () => { throw new TypeError("network") } })
    addToBuyerCart.mockResolvedValue({ ok: false })
    const outcome = await buyNowWithoutLogin({ productId: "lst_x", qty: 1 }, { ...META, productId: "lst_x" })
    expect(outcome).toBe("error")
    expect(buyNowFeedbackKey(outcome)).toBe("retryLater")
  })

  it("no one-tap buy outcome is silent except a redirect or the identity sheet", () => {
    expect(buyNowFeedbackKey("stripe")).toBeNull()
    expect(buyNowFeedbackKey("cart")).toBeNull()
    expect(buyNowFeedbackKey("needs_identity")).toBeNull()
    expect(buyNowFeedbackKey({ kind: "out_of_stock" })).toBe("productOutOfStock")
    expect(buyNowFeedbackKey({ kind: "something_new" })).toBe("retryLater")
  })

  it("the hook announces the outcome INLINE (the global toaster is unmounted on immersive routes)", async () => {
    const { isImmersiveBuyerRoute } = await import("@/lib/mobile-chrome")
    // Where one-tap buy lives, Sonner renders nothing: a toast would be silently dropped (Vercel review, 02/12).
    for (const route of ["/discover", "/pulse", "/marketplace/cmtcyp6i70003jp04yr9594yd"]) expect(isImmersiveBuyerRoute(route)).toBe(true)
    const hook = read("hooks/use-buy-now-with-identity.tsx")
    expect(hook).not.toMatch(/from "sonner"|import\("sonner"\)/)
    expect(hook).toMatch(/<BuyNowNotice/)
    expect(hook).toMatch(/options\.feedback !== "caller"\) announce\(outcome\)/)
    expect(hook).toMatch(/announce\(outcome\)\n {2}\}, \[announce, runBuyNow\]\)/) // after the identity sheet
    // The product page uses the same inline notice for its own refusal messages.
    const pdp = read("app/marketplace/[id]/use-listing-detail-controller.ts")
    expect(pdp).toMatch(/showBuyNowNotice\("productTemporarilyUnavailable"\)/)
    expect(pdp).toMatch(/showBuyNowNotice\("retryLater"\)/)
    // Every caller mounts the fragment that carries the notice.
    for (const f of ["app/marketplace/marketplace-listing-card.tsx", "components/discover-feed.tsx", "components/pulse/affisell-pulse-experience.tsx", "components/pulse/buyer-swipe-commerce.tsx", "app/marketplace/[id]/marketplace-listing-detail.tsx"]) {
      expect(read(f), f).toMatch(/\{identitySheet\}/)
    }
    for (const f of ["app/marketplace/marketplace-listing-card.tsx", "components/discover-feed.tsx", "components/pulse/affisell-pulse-experience.tsx"]) {
      expect(read(f), f).not.toMatch(/feedback: "caller"/)
    }
    // Callers that opt out must handle the new outcome themselves.
    for (const f of ["app/marketplace/[id]/use-listing-detail-controller.ts", "components/pulse/buyer-swipe-commerce.tsx"]) {
      const src = read(f)
      expect(src, f).toMatch(/feedback: "caller"/)
      expect(src, f).toMatch(/outcome\.kind === "temporarily_unavailable"/)
    }
  })
})

describe("hidden from DISCOVERY, reachable DIRECTLY", () => {
  const closedAutoDs = { importSource: { equals: "autods", mode: "insensitive" as const } }

  it("no exclusion (today, before C1) → the very same where object: no runtime change", () => {
    const where = { isListed: true, product: { active: true } }
    expect(discoveryExclusion()).toBeNull()
    expect(withDiscoveryExclusion(where)).toBe(where)
    const pw = { active: true }
    expect(withDiscoveryProductExclusion(pw)).toBe(pw)
  })

  it("with an exclusion, the caller's own keys cannot override it (AND, not a nested product clause)", () => {
    setDiscoveryExclusionProvider(() => closedAutoDs)
    const wrapped = withDiscoveryExclusion({ isListed: true, product: { categoryId: "c1" } })
    expect(wrapped).toEqual({ AND: [{ isListed: true, product: { categoryId: "c1" } }, { NOT: { product: closedAutoDs } }] })
    // A call site that spreads the result and sets `product` again keeps the exclusion.
    expect({ ...wrapped, product: { id: "x" } }.AND).toEqual(wrapped.AND)
  })

  it("a provider that throws hides nothing (fail-open for display; the payment gate still refuses)", () => {
    setDiscoveryExclusionProvider(() => {
      throw new Error("flag unreadable")
    })
    const where = { isListed: true }
    expect(withDiscoveryExclusion(where)).toBe(where)
  })

  /** Every buyer-facing use of the listed-listing filter, classified. A new call site must be classified here. */
  const DISCOVERY = [
    "app/api/carousel/home-picks/route.ts",
    "app/api/carousel/consultations/route.ts",
    "app/api/carousel/ai-picks/route.ts",
    "app/api/products/bestsellers/route.ts",
    "app/api/products/new-arrivals/route.ts",
    "app/u/[username]/page.tsx",
    "lib/marketplace-search.server.ts",
    "lib/agent-catalog-search.ts",
    "lib/dona/dona-catalog-search.ts",
    "lib/marketplace-listing-category-index.server.ts",
    "lib/home-flash-shops.server.ts",
    "lib/buyer-discovery-data.ts",
    "lib/marketplace-discovery-facets.ts",
    "lib/marketplace-listings-query.ts",
    "lib/marketplace-category-counts.ts",
    "lib/browse-category-scope-counts.ts",
    "lib/pulse-feed-data.ts",
    "lib/home-discovery.server.ts",
    "lib/home-marketplace-data.ts",
    "lib/home-selection.server.ts",
    "lib/luxury-data.server.ts",
    "lib/load-marketplace-pdp-cross-sell.ts",
    "lib/auctions-data.server.ts",
    "lib/boutique/load-reseller-storefront.server.ts",
    "lib/ghost/similar-products.ts",
  ]
  /** Direct access (a page someone already holds the link to, a cart, a payment) or internal use: never hidden. */
  const DIRECT_OR_INTERNAL = [
    "app/product/[id]/page.tsx", // product page — founder decision: stays reachable, says "temporarily unavailable"
    "lib/seo-sitemap.ts", // the page stays indexable
    // Per-product SEO landing pages and THEIR sitemap rows: a direct link, not a list (Vercel review, 02/12).
    "lib/seo-parasite.server.ts",
    "app/wishlist/page.tsx",
    "lib/guest-wishlist-server.ts",
    "lib/wishlist-card-status.server.ts",
    "lib/wishlist-current-price.server.ts",
    "app/api/cron/wishlist-price-alerts/route.ts",
    "app/api/cart/add/route.ts",
    "app/api/cart/line-image/route.ts",
    "lib/merge-guest-cart-server.ts",
    "lib/listing-card-image.server.ts",
    "lib/marketplace-checkout.ts", // payment: the server gate of #35 decides, not a list filter
    "lib/agent-checkout.ts",
    "lib/blind-dropship-checkout.ts",
    "app/api/checkout/blind-eligibility/route.ts",
    "lib/boutique/create-reseller-order.server.ts",
    "lib/booking/waitlist.ts",
    "app/api/store/my-listings/route.ts", // seller's own list → contract C3 shows "not sellable" instead of hiding
    "lib/storefront-brand-ai-theme.server.ts",
    "lib/storefront-brand-field-generate.server.ts",
    "lib/boutique/boutique-ai-theme.server.ts",
    "lib/boutique/haute-gamme-themes.server.ts",
    "lib/radar/affisell-fr-catalog.server.ts",
    // Visual search: PR #57 (session B) edits this route; wired after it merges, listed as pending in the contracts doc.
    "app/api/search/visual/route.ts",
  ]

  it("every discovery surface wraps its query; no direct-access path does", () => {
    for (const f of DISCOVERY) expect(read(f), f).toMatch(/withDiscoveryExclusion\(/)
    for (const f of DIRECT_OR_INTERNAL) expect(read(f), f).not.toMatch(/withDiscoveryExclusion|discovery-listing-where/)
  })

  it("a single-listing lookup (product detail) is never filtered, even inside a discovery file", () => {
    for (const f of DISCOVERY) {
      for (const m of read(f).matchAll(/\.(findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow)\(\{[\s\S]{0,80}/g)) {
        expect(m[0], f).not.toMatch(/withDiscoveryExclusion/)
      }
    }
    // The reseller boutique product page (found by the Vercel review): detail loader unwrapped, storefront grid wrapped.
    const boutique = read("lib/boutique/load-reseller-storefront.server.ts")
    const detail = boutique.slice(boutique.indexOf("export async function loadResellerBoutiqueProductDetail"))
    expect(detail.slice(0, detail.indexOf("select:"))).not.toMatch(/withDiscoveryExclusion/)
  })

  it("no call site of the listed-listing filter is left unclassified", () => {
    const files = new Set<string>()
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (e.name !== "node_modules" && e.name !== "__tests__" && !e.name.startsWith(".")) walk(rel)
        } else if (/\.(ts|tsx)$/.test(e.name) && read(rel).includes("buyerListedAffiliateProductWhere")) files.add(rel)
      }
    }
    for (const d of ["app", "lib", "components"]) walk(d)
    files.delete("lib/marketplace-buyer-product-filter.ts")
    files.delete("lib/commerce/discovery-listing-where.ts") // the seam itself (comments only)
    const classified = new Set([...DISCOVERY, ...DIRECT_OR_INTERNAL])
    expect([...files].filter((f) => !classified.has(f)).sort()).toEqual([])
  })
})

describe("MIXED CART — one unpayable line among payable ones", () => {
  it("each line gets its own verdict from one advisory answer", () => {
    const answer = { unavailableProductIds: ["lst_autods"] }
    expect(purchasabilityFromAdvisory("lst_autods", answer)).toBe("temporarily_unavailable")
    expect(purchasabilityFromAdvisory("lst_native", answer)).toBe("payable")
    expect(purchasabilityFromAdvisory("lst_cj", answer)).toBe("payable")
  })

  it("the whole payment is refused (never half-charged) and the message tells what to do", () => {
    const body = refusal409(["lst_autods"])
    expect(checkoutRefusalKind(409, body)).toBe("temporarily_unavailable")
    const fr = JSON.parse(read("messages/fr.json")).checkoutErrors
    expect(fr.temporarilyUnavailable).toMatch(/pas été débité/)
    expect(fr.temporarilyUnavailable).toMatch(/Retirez-le/)
  })
})

const NOW = new Date("2026-12-02T12:00:00Z")
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString()

describe("PAID ORDER — supplier to check (contract C2)", () => {
  it("is exact from day 0 with `attention`, and never shown once delivered / refunded", () => {
    const base = { status: "paid", createdAt: daysAgo(0), trackingNumber: null, deliveredAt: null }
    expect(buyerOrderSituation({ ...base, attention: "supplier_check" }, NOW)).toEqual({ kind: "supplier_check", days: 0 })
    expect(buyerOrderSituation({ ...base, status: "refunded", attention: "supplier_check" }, NOW).kind).toBe("none")
    expect(buyerOrderSituation({ ...base, attention: "refund_in_progress" }, NOW).kind).toBe("refund_in_progress")
  })

  it("promises neither a deadline nor an automatic refund nor an e-mail (decision 2), in every locale", () => {
    for (const loc of LOCALES) {
      const body: string = JSON.parse(read(`messages/${loc}.json`)).buyerOrderDetail.situationSupplierCheckBody
      expect(body, loc).not.toMatch(/\d/) // no "within 48 h"
      expect(body, loc).not.toMatch(/rembours|refund|erstatt|reembols|rimbors|terugbeta|zwrot|退款/i)
      expect(body, loc).not.toMatch(/écrivons|we'll (write|email)|schreiben|escribiremos|scriveremo|mailen|napiszemy|通知您/i)
    }
  })
})

describe("PAID ORDER — no tracking for 4 days (display threshold only, decision 3)", () => {
  const base = { status: "paid", trackingNumber: null, deliveredAt: null }
  it("appears at the threshold, not before, and disappears with any tracking or delivery", () => {
    expect(PREPARING_LONG_AFTER_DAYS).toBe(4)
    expect(buyerOrderSituation({ ...base, createdAt: daysAgo(3.9) }, NOW).kind).toBe("none")
    expect(buyerOrderSituation({ ...base, createdAt: daysAgo(4) }, NOW)).toEqual({ kind: "preparing_long", days: 4 })
    expect(buyerOrderSituation({ ...base, createdAt: daysAgo(9), trackingNumber: "LP123" }, NOW).kind).toBe("none")
    expect(buyerOrderSituation({ ...base, createdAt: daysAgo(9), deliveredAt: daysAgo(1) }, NOW).kind).toBe("none")
    expect(buyerOrderSituation({ ...base, status: "shipped", createdAt: daysAgo(9) }, NOW).kind).toBe("none")
    expect(buyerOrderSituation({ ...base, createdAt: "not a date" }, NOW).kind).toBe("none")
  })

  it("never says the order has not shipped", () => {
    const fr = JSON.parse(read("messages/fr.json")).buyerOrderDetail
    const en = JSON.parse(read("messages/en.json")).buyerOrderDetail
    expect(fr.situationPreparingLongTitle).not.toMatch(/pas encore partie|pas été expédiée/i)
    expect(fr.situationPreparingLongBody).toMatch(/ne veut pas dire qu'elle n'est pas partie/)
    expect(en.situationPreparingLongTitle).not.toMatch(/not (yet )?shipped|hasn't left/i)
    expect(en.situationPreparingLongBody).toMatch(/does not mean it hasn't shipped/)
  })
})

const LOCALES = ["fr", "en", "de", "es", "it", "nl", "pl", "zh"] as const

describe("TRANSLATIONS — eight locales", () => {
  const KEYS: Array<[string, string, string[]]> = [
    ["Product", "temporarilyUnavailable", []],
    ["Product", "adding", []],
    ["Product", "redirecting", []],
    ["checkoutErrors", "temporarilyUnavailable", []],
    ["checkoutErrors", "retryLater", []],
    ["checkoutErrors", "productTemporarilyUnavailable", []],
    ["checkoutErrors", "productOutOfStock", []],
    ["checkoutErrors", "dismiss", []],
    ["buyerOrderDetail", "situationPreparingLongTitle", []],
    ["buyerOrderDetail", "situationPreparingLongBody", ["{days}"]],
    ["buyerOrderDetail", "situationSupplierCheckTitle", []],
    ["buyerOrderDetail", "situationSupplierCheckBody", []],
    ["buyerOrderDetail", "situationRefundTitle", []],
    ["buyerOrderDetail", "situationRefundBody", []],
    ["buyerOrderDetail", "situationContactSupport", []],
  ]
  const all = Object.fromEntries(LOCALES.map((l) => [l, JSON.parse(read(`messages/${l}.json`))]))

  it.each(LOCALES)("%s: every key present, non-empty, placeholders kept, no raw server code", (loc) => {
    for (const [ns, key, placeholders] of KEYS) {
      const v = all[loc][ns]?.[key]
      expect(typeof v === "string" && v.trim().length > 0, `${loc} ${ns}.${key}`).toBe(true)
      for (const ph of placeholders) expect(v, `${loc} ${ns}.${key}`).toContain(ph)
      expect(v, `${loc} ${ns}.${key}`).not.toMatch(/[A-Z]{3,}_[A-Z_]{3,}|checkout_|_refused/)
    }
  })

  it.each(LOCALES.filter((l) => l !== "fr"))("%s: actually translated (not a copy of the French text)", (loc) => {
    for (const [ns, key] of KEYS) {
      if (key === "situationContactSupport" && loc === "en") continue
      expect(all[loc][ns][key], `${loc} ${ns}.${key}`).not.toBe(all.fr[ns][key])
    }
  })

  it("the buyer never sees a raw refusal code: blind checkout and fast buy go through the translated mapping", () => {
    expect(read("app/checkout/blind/page.tsx")).toMatch(/checkoutRefusalKind/)
    // A failed buy of a non-bookable product no longer gets the booking hint ("pick a time slot").
    expect(read("app/marketplace/[id]/use-listing-detail-controller.ts")).toMatch(/const bookable = bookingCheckoutLive/)
  })
})
