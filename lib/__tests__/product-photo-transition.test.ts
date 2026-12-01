import fs from "node:fs"
import path from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  CARD_PHOTO_HANDOFF_TTL_MS,
  clearCardPhotoHandoff,
  peekCardPhoto,
  photoTransitionAllowed,
  productPhotoTransitionName,
  rememberCardPhoto,
} from "@/lib/product-photo-transition"

afterEach(() => clearCardPhotoHandoff())

describe("card → product page photo transition", () => {
  it("names are CSS identifiers derived from the listing id (same on the card and the page)", () => {
    expect(productPhotoTransitionName("lst_123")).toBe("product-photo-lst_123")
    expect(productPhotoTransitionName("a b/c?d")).toBe("product-photo-a_b_c_d")
    expect(productPhotoTransitionName("")).toBeNull()
    expect(productPhotoTransitionName(null)).toBeNull()
  })

  it("never moves with reduced motion, Data Saver or a low-end device", () => {
    expect(photoTransitionAllowed({})).toBe(true)
    expect(photoTransitionAllowed({ hardwareConcurrency: 8, deviceMemoryGb: 8 })).toBe(true)
    expect(photoTransitionAllowed({ reducedMotion: true })).toBe(false)
    expect(photoTransitionAllowed({ saveData: true })).toBe(false)
    expect(photoTransitionAllowed({ hardwareConcurrency: 2 })).toBe(false)
    expect(photoTransitionAllowed({ deviceMemoryGb: 1 })).toBe(false)
  })

  it("hands the tapped photo to THAT product page only, briefly, https only", () => {
    rememberCardPhoto("lst_1", "https://cdn.example/p.jpg_640x640q75.jpg_.webp", 1000)
    expect(peekCardPhoto("lst_1", 1500)).toBe("https://cdn.example/p.jpg_640x640q75.jpg_.webp")
    expect(peekCardPhoto("lst_2", 1500)).toBeNull()
    expect(peekCardPhoto("lst_1", 1000 + CARD_PHOTO_HANDOFF_TTL_MS + 1)).toBeNull()
    rememberCardPhoto("lst_3", "data:image/png;base64,AAAA", 1000)
    expect(peekCardPhoto("lst_3", 1001)).toBeNull()
  })

  it("wiring: card photo and both product-page heroes share the transition; root never crossfades; reduced motion stops it", () => {
    const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), "utf8")
    expect(read("components/product/ProductCard.tsx")).toMatch(/<ProductPhotoTransition listingId=\{isBuyer \? listingId : null\}>/)
    expect(read("components/product/product-media-gallery.tsx")).toMatch(/<ProductPhotoTransition listingId=\{listingId\}>/)
    expect(read("components/product/mobile-product-gallery-carousel.tsx")).toMatch(/ActiveSlidePhoto active=\{i === scrollIndex\}/)
    const css = read("app/globals.css")
    expect(css).toMatch(/::view-transition-old\(root\),\s*::view-transition-new\(root\) \{\s*animation: none;/)
    expect(css).toMatch(/prefers-reduced-motion: reduce\) \{\s*::view-transition-group\(\*\)/)
    // React drives it on its own in this Next version (measured): no global experimental flag is turned on.
    expect(read("next.config.ts")).not.toMatch(/viewTransition: true/)
  })
})
