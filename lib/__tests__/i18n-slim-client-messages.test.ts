import { describe, expect, it } from "vitest"

import { loadAppMessages } from "@/lib/i18n-load-messages"
import {
  pickClientMessages,
  slimClientMessagesForDedicatedStorefront,
} from "@/lib/i18n-slim-client-messages"

describe("i18n-slim-client-messages", () => {
  it("drops storefront.brandStudio from buyer slim bundle", () => {
    const full = loadAppMessages("en")
    const slim = pickClientMessages(full, ["storefront", "boutique"])
    const storefront = slim.storefront as Record<string, unknown>
    expect(storefront.brandStudio).toBeUndefined()
    expect(storefront.buyerChrome).toBeTruthy()
    expect(slim.boutique).toBeTruthy()
  })

  it("includes PDP namespaces on shop product paths", () => {
    const full = loadAppMessages("en")
    const slim = slimClientMessagesForDedicatedStorefront(
      full,
      "/shops/demo-shop/product/ap_123"
    )
    expect(slim.Product).toBeTruthy()
    // The PDP trust row (returns / payment / delivery) is a client component bound to this namespace.
    expect(slim.pdpTrust).toBeTruthy()
    expect(slim.reviews).toBeTruthy()
    expect(slim.marketplace).toBeTruthy()
    expect((slim.storefront as Record<string, unknown>).brandStudio).toBeUndefined()
  })

  it("includes chrome + consent namespaces on shop home", () => {
    const full = loadAppMessages("en")
    const slim = slimClientMessagesForDedicatedStorefront(full, "/shops/demo-shop")
    expect(slim.PublicNav).toBeTruthy()
    expect(slim.footer).toBeTruthy()
    expect(slim.cookieBanner).toBeTruthy()
    expect(slim.legion).toBeTruthy()
    expect(slim.ghostCheckout).toBeTruthy()
  })

  it("ships the success + marketplace namespaces for the cart and post-purchase pages", () => {
    const full = loadAppMessages("en")
    for (const path of ["/success", "/cart"]) {
      const slim = slimClientMessagesForDedicatedStorefront(full, path)
      expect(slim.success).toBeTruthy()
      expect(slim.marketplace).toBeTruthy()
    }
    const home = slimClientMessagesForDedicatedStorefront(full, "/shops/demo-shop")
    expect(home.success).toBeUndefined()
  })

  it("ships the contact + legal namespaces on public support/legal pages (contact form is a client component)", () => {
    const full = loadAppMessages("en")
    for (const path of ["/contact", "/legal/cgv", "/support", "/cookies"]) {
      const slim = slimClientMessagesForDedicatedStorefront(full, path)
      expect(slim.contact, path).toBeTruthy()
      expect(slim.legal, path).toBeTruthy()
    }
  })

  it("keeps minimal bundle on supplier storefront paths", () => {
    const full = loadAppMessages("en")
    const slim = slimClientMessagesForDedicatedStorefront(full, "/store/supplier/acme")
    expect(slim.errors).toBeTruthy()
    expect(slim.cookieBanner).toBeTruthy()
    expect(slim.storefront).toBeUndefined()
    expect(slim.boutique).toBeUndefined()
  })

  it("shop home slim is smaller than full bundle", () => {
    const full = loadAppMessages("en")
    const slim = slimClientMessagesForDedicatedStorefront(full, "/shops/demo-shop")
    expect(JSON.stringify(slim).length).toBeLessThan(JSON.stringify(full).length * 0.5)
  })

  it("every shop surface that can buy gets the one-tap buy feedback namespace (no key shown as text)", async () => {
    const fs = await import("node:fs")
    const path = await import("node:path")
    const root = path.resolve(__dirname, "../..")
    // The namespaces the buy-now hook and its notice read — derived from the source, so a new one cannot be forgotten.
    const hook = fs.readFileSync(path.join(root, "hooks/use-buy-now-with-identity.tsx"), "utf8")
    const used = [...hook.matchAll(/useTranslations\("([^"]+)"\)/g)].map((m) => m[1])
    expect(used).toContain("checkoutErrors")
    const full = loadAppMessages("en")
    for (const p of ["/shops/demo-shop/product/ap_123", "/shops/demo-shop", "/store/demo", "/cart", "/success"]) {
      const slim = slimClientMessagesForDedicatedStorefront(full, p)
      for (const ns of used) {
        const messages = slim[ns] as Record<string, string> | undefined
        expect(messages, `${p} ${ns}`).toBeTruthy()
        for (const key of ["dismiss", "productTemporarilyUnavailable", "productOutOfStock", "retryLater"]) {
          expect(typeof messages?.[key], `${p} ${ns}.${key}`).toBe("string")
        }
      }
    }
  })
})
