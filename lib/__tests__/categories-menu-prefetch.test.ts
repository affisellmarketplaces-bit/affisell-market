import fs from "node:fs"
import path from "node:path"

import { describe, expect, it } from "vitest"

import {
  CATEGORIES_MENU_MIN_WIDTH_PX,
  shouldIdlePrefetchCategoriesMenu,
} from "@/lib/categories-menu-prefetch"

describe("categories mega-menu — when the tree may be downloaded", () => {
  it("never on a phone or tablet (the menu is hidden below lg)", () => {
    expect(shouldIdlePrefetchCategoriesMenu({ viewportWidth: 375 })).toBe(false)
    expect(shouldIdlePrefetchCategoriesMenu({ viewportWidth: 1023 })).toBe(false)
  })

  it("desktop: idle warm-up, except Save-Data and slow links", () => {
    expect(shouldIdlePrefetchCategoriesMenu({ viewportWidth: CATEGORIES_MENU_MIN_WIDTH_PX })).toBe(true)
    expect(shouldIdlePrefetchCategoriesMenu({ viewportWidth: 1440, effectiveType: "4g" })).toBe(true)
    expect(shouldIdlePrefetchCategoriesMenu({ viewportWidth: 1440, saveData: true })).toBe(false)
    expect(shouldIdlePrefetchCategoriesMenu({ viewportWidth: 1440, effectiveType: "3g" })).toBe(false)
  })

  it("the breakpoint matches the menu container (`hidden lg:flex`)", () => {
    const nav = fs.readFileSync(path.resolve(__dirname, "../../components/layout/PublicNav.tsx"), "utf8")
    const container = nav.slice(nav.lastIndexOf("<div", nav.indexOf("<PublicCategoriesMegaMenu")), nav.indexOf("<PublicCategoriesMegaMenu"))
    expect(container).toMatch(/\bhidden\b/)
    expect(container).toMatch(/\blg:flex\b/)
    expect(CATEGORIES_MENU_MIN_WIDTH_PX).toBe(1024)
  })

  it("guard: the menu's tree request stays conditional (it used to fire on every page, phones included)", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../../components/layout/PublicCategoriesMegaMenu.tsx"), "utf8")
    expect(src).toMatch(/useSWR<CategoriesPayload>\(wanted \? "\/api\/categories" : null/)
    expect(src).not.toMatch(/useSWR<CategoriesPayload>\("\/api\/categories"/)
  })
})
