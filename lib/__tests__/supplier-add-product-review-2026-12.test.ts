import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import en from "@/messages/en.json"
import fr from "@/messages/fr.json"
import { isChinaBuyRouteOnProductSaveEnabled } from "@/lib/china-buying/product-save-routing"
import { readSupplierProductJsonBody } from "@/lib/supplier-products-json-body"

type Tree = Record<string, unknown>
const at = (root: unknown, path: string): Tree | undefined =>
  path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Tree)[k] : undefined), root) as
    | Tree
    | undefined

function jsonRequest(body: string): Request {
  return new Request("https://affisell.test/api/supplier/products", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  })
}

describe("supplier product writes — malformed JSON is a 400, never a 500", () => {
  it("accepts a plain object", async () => {
    const r = await readSupplierProductJsonBody(jsonRequest(JSON.stringify({ name: "Sac", price: 20 })))
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.body).toEqual({ name: "Sac", price: 20 })
  })

  for (const [label, body] of [
    ["empty body", ""],
    ["truncated JSON", '{"name": "Sac"'],
    ["null", "null"],
    ["an array", "[1,2]"],
    ["a string", '"hello"'],
    ["a number", "42"],
  ] as const) {
    it(`refuses ${label} with 400 invalid_json`, async () => {
      const r = await readSupplierProductJsonBody(jsonRequest(body))
      expect(r.ok).toBe(false)
      if (!r.ok) {
        expect(r.response.status).toBe(400)
        expect(await r.response.json()).toEqual({ error: "invalid_json" })
      }
    })
  }

  it("is used by POST, PUT and PATCH — no bare req.json() left in the supplier product routes", () => {
    for (const file of ["app/api/supplier/products/route.ts", "app/api/supplier/products/[id]/route.ts"]) {
      const src = readFileSync(file, "utf8")
      expect(src, file).not.toMatch(/await req\.json\(\)/)
      expect(src, file).toContain("readSupplierProductJsonBody(req)")
    }
  })
})

describe("China buying agent on product save — a module behind a switch, OFF by default", () => {
  it("is off when unset, empty or anything but 1/true", () => {
    expect(isChinaBuyRouteOnProductSaveEnabled({})).toBe(false)
    for (const v of ["", "0", "false", "no", "yes", "on", "enabled"]) {
      expect(isChinaBuyRouteOnProductSaveEnabled({ CHINA_BUY_ROUTE_ON_PRODUCT_SAVE: v }), v).toBe(false)
    }
  })

  it("is on only for 1 / true", () => {
    for (const v of ["1", "true", " TRUE ", "True"]) {
      expect(isChinaBuyRouteOnProductSaveEnabled({ CHINA_BUY_ROUTE_ON_PRODUCT_SAVE: v }), v).toBe(true)
    }
  })

  it("every product-save call to routeChinaBuy is guarded by the switch", () => {
    for (const file of ["app/api/supplier/products/route.ts", "app/api/supplier/products/[id]/route.ts"]) {
      const src = readFileSync(file, "utf8")
      const calls = [...src.matchAll(/void routeChinaBuy\(/g)]
      expect(calls.length, file).toBeGreaterThan(0)
      for (const c of calls) {
        const before = src.slice(Math.max(0, c.index! - 260), c.index!)
        expect(before, file).toContain("isChinaBuyRouteOnProductSaveEnabled()")
      }
    }
  })
})

describe("supplier add-product — no hard-coded English left on the default path", () => {
  const FILES: Array<[string, Record<string, string>]> = [
    ["components/supplier/supplier-ai-publish-panel.tsx", { t: "supplier.aiPublishPanel" }],
    ["components/supplier/supplier-product-add-hub.tsx", { tForm: "supplier.form" }],
    ["app/dashboard/supplier/products/new/page.tsx", { tForm: "supplier.form" }],
  ]

  for (const [file, translators] of FILES) {
    it(`${file}: every key exists in fr AND en`, () => {
      const src = readFileSync(file, "utf8")
      const missing: string[] = []
      for (const [fn, ns] of Object.entries(translators)) {
        for (const [loc, root] of [
          ["fr", fr],
          ["en", en],
        ] as const) {
          const tree = at(root, ns)
          expect(tree, `${loc} ${ns}`).toBeTruthy()
          for (const m of src.matchAll(new RegExp(`\\b${fn}\\(\\s*"([A-Za-z0-9_]+)"`, "g"))) {
            if (!(m[1]! in tree!)) missing.push(`${loc}:${ns}.${m[1]}`)
          }
        }
      }
      expect(missing).toEqual([])
    })
  }

  it("the strings that used to be hard-coded are gone", () => {
    const checks: Array<[string, string[]]> = [
      ["app/dashboard/supplier/products/new/page.tsx", ["Loading workspace…", "Loading supplier workspace"]],
      ["components/supplier/supplier-product-add-hub.tsx", ['"Untitled draft"']],
      ["components/supplier/supplier-add-product-form.tsx", ['aria-label="Loading listing"']],
      [
        "components/supplier/supplier-ai-publish-panel.tsx",
        ["Listing draft applied", "Add a title (2+ characters)", "Working title", "Generating…", '"Générer"'],
      ],
    ]
    for (const [file, needles] of checks) {
      const src = readFileSync(file, "utf8")
      for (const n of needles) expect(src.includes(n), `${file}: ${n}`).toBe(false)
    }
  })
})
