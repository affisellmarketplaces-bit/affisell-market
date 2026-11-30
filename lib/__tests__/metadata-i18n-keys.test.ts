import fs from "node:fs"
import path from "node:path"

import { describe, expect, it } from "vitest"

/**
 * Every translation key read by a page's SEO metadata must exist in all 8 catalogues, with the same {variables}.
 *
 * Why: a key missing from `messages/en.json` makes next-intl log `MISSING_MESSAGE` and return the raw key path — on a
 * `generateMetadata` that means the literal string "storefront.staticPages.defaults.faq.metaDescription" became the
 * <meta name="description"> of every shop FAQ page (seen in production on 2026-11-30). A key missing only from another
 * locale silently falls back to English (`loadAppMessages` merges over EN), so a French shop gets an English snippet
 * in search results. A {variable} that one locale adds and the code never passes makes the formatter throw.
 *
 * How: a static scan, no rendering. A file is in scope when it declares SEO metadata (`generateMetadata` or the
 * `Metadata` type) and calls `getTranslations`. Inside it, each `const x = await getTranslations("ns")` (or
 * `{ namespace: "ns" }`) binding is followed until the next binding of the same name, and every literal `x("key")` in
 * that span is resolved. Dynamic keys are out of reach of a static scan; the coverage floor below makes sure the scanner
 * keeps understanding the code base (a refactor that hides every call from it must fail here, not pass silently).
 */

const ROOT = path.resolve(__dirname, "../..")
const LOCALES = ["en", "fr", "de", "es", "it", "nl", "pl", "zh"] as const
const SCAN_DIRS = ["app", "components", "lib"]

type Tree = { [k: string]: unknown }
const catalogues = Object.fromEntries(
  LOCALES.map((l) => [l, JSON.parse(fs.readFileSync(path.join(ROOT, "messages", `${l}.json`), "utf8")) as Tree])
) as Record<(typeof LOCALES)[number], Tree>

function lookup(tree: Tree, key: string): unknown {
  let node: unknown = tree
  for (const part of key.split(".")) {
    if (!node || typeof node !== "object" || !(part in (node as Tree))) return undefined
    node = (node as Tree)[part]
  }
  return node
}

/** Top-level ICU arguments: `{name}`, `{count, plural, …}` → name, count (nested plural branches are not arguments). */
function icuArguments(message: string): string[] {
  const args = new Set<string>()
  let depth = 0
  for (let i = 0; i < message.length; i++) {
    const ch = message[i]
    if (ch === "{") {
      if (depth === 0) {
        const m = /^\{\s*([A-Za-z_][\w]*)\s*[,}]/.exec(message.slice(i))
        if (m) args.add(m[1])
      }
      depth++
    } else if (ch === "}") depth = Math.max(0, depth - 1)
  }
  return [...args].sort()
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name.startsWith(".")) continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

const BINDING =
  /(?:const|let)\s+(\w+)\s*=\s*await\s+getTranslations\(\s*(?:"([^"]*)"|\{[^}]*?namespace:\s*"([^"]*)"[^}]*\}|\{[^}]*\})?\s*\)/g

/** `raw`: read with `t.raw(…)`, which may return an array or an object (e.g. rotating slogans), not only a string. */
type Use = { file: string; key: string; raw: boolean }

function metadataTranslationUses(): { files: string[]; uses: Use[]; unresolvedFiles: string[] } {
  const files: string[] = []
  const uses: Use[] = []
  const unresolvedFiles: string[] = []
  for (const dir of SCAN_DIRS) {
    for (const file of walk(path.join(ROOT, dir))) {
      const src = fs.readFileSync(file, "utf8")
      if (!src.includes("getTranslations")) continue
      if (!/\bgenerateMetadata\b|\bMetadata\b/.test(src)) continue
      const rel = path.relative(ROOT, file)
      files.push(rel)
      const bindings = [...src.matchAll(BINDING)]
      let found = 0
      bindings.forEach((b, i) => {
        const name = b[1]
        const ns = b[2] ?? b[3] ?? ""
        const next = bindings.slice(i + 1).find((x) => x[1] === name)
        const span = src.slice(b.index! + b[0].length, next ? next.index : src.length)
        const call = new RegExp(`\\b${name}(\\.(?:rich|markup|raw))?\\(\\s*"([^"]+)"`, "g")
        for (const m of span.matchAll(call)) {
          uses.push({ file: rel, key: ns ? `${ns}.${m[2]}` : m[2], raw: m[1] === ".raw" })
          found++
        }
      })
      if (found === 0) unresolvedFiles.push(rel)
    }
  }
  return { files, uses, unresolvedFiles }
}

describe("SEO metadata translation keys", () => {
  const { files, uses, unresolvedFiles } = metadataTranslationUses()

  it("the scanner still understands the code base (coverage floor)", () => {
    // 2026-11-30: 49 files, 330+ literal keys. Lower these floors only if pages were really removed.
    expect(files.length).toBeGreaterThanOrEqual(40)
    expect(uses.length).toBeGreaterThanOrEqual(300)
    // A file that reads translations for its metadata but in a shape the scanner can not follow: make the call literal
    // (`const t = await getTranslations("ns"); t("key")`) rather than widening this list.
    expect(unresolvedFiles).toEqual([])
  })

  it.each(LOCALES)("every metadata key exists in %s, non-empty", (locale) => {
    const problems: string[] = []
    for (const { file, key, raw } of uses) {
      const value = lookup(catalogues[locale], key)
      if (raw && value !== undefined && typeof value !== "string") {
        if (Array.isArray(value) ? value.length === 0 : Object.keys(value as Tree).length === 0)
          problems.push(`${key} (${file}) → empty`)
        continue
      }
      if (typeof value !== "string") problems.push(`${key} (${file}) → missing`)
      else if (!value.trim()) problems.push(`${key} (${file}) → empty`)
    }
    expect([...new Set(problems)]).toEqual([])
  })

  it.each(LOCALES.filter((l) => l !== "en"))("%s uses the same {variables} as en for every metadata key", (locale) => {
    const problems: string[] = []
    for (const { file, key } of uses) {
      const en = lookup(catalogues.en, key)
      const other = lookup(catalogues[locale], key)
      if (typeof en !== "string" || typeof other !== "string") continue // reported by the presence test
      const a = icuArguments(en).join(",")
      const b = icuArguments(other).join(",")
      if (a !== b) problems.push(`${key} (${file}): en {${a}} ≠ ${locale} {${b}}`)
    }
    expect([...new Set(problems)]).toEqual([])
  })

  it("shop FAQ pages get a real description (regression 2026-11-30)", () => {
    for (const locale of LOCALES) {
      const value = lookup(catalogues[locale], "storefront.staticPages.defaults.faq.metaDescription")
      expect(typeof value, locale).toBe("string")
      expect(value as string, locale).toContain("{name}")
      // A search snippet: long enough to say something, short enough not to be cut mid-sentence by Google (~160).
      expect((value as string).length, locale).toBeGreaterThanOrEqual(20) // CJK is dense: 37 characters say as much as 90 in Latin scripts
      expect((value as string).length, locale).toBeLessThanOrEqual(160)
    }
  })
})
