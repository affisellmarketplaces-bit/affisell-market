#!/usr/bin/env node
/**
 * READ-THEN-ABSOLUTE-WRITE detector (warn mode). Session B, "Concurrency Proof Engine" step 1.
 *
 * Flags, per function body, a Prisma `update`/`upsert` whose `data` sets a numeric-looking field to a COMPUTED value
 * (`field: someVariable` or `field: a ± b`) when the same field was READ earlier in that function. That is the shape of
 * the agent-withdrawal race fixed in #79: two concurrent requests read the same value and both write their result
 * (lost update / double debit). The safe forms are `{ increment }` / `{ decrement }` or a conditional `updateMany`.
 *
 * Heuristic, not a proof: it reports candidates for a human. WARN mode: always exits 0 unless `--strict`.
 * Exemptions: a line ending with `// race-ok: <reason>` (the reason is mandatory and printed).
 *
 *   node scripts/check-read-then-write.mjs [--json] [--strict] [paths…]   (default: lib app)
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const args = process.argv.slice(2)
const json = args.includes("--json")
const strict = args.includes("--strict")
const roots = args.filter((a) => !a.startsWith("--"))
const SKIP = /(__tests__|node_modules|\.next|\/generated\/)/
/** Fields that hold money, stock or counters — the ones where a lost update costs something. */
const FIELD = /^(?:\w*(?:Cents|Balance|balance|Credits|credits|stock|Stock|quantity|Quantity|count|Count|remaining|Remaining|points|Points))$/

function* files(dir) {
  if (statSync(dir).isFile()) {
    yield dir
    return
  }
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (SKIP.test(p)) continue
    const st = statSync(p)
    if (st.isDirectory()) yield* files(p)
    else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\./.test(name)) yield p
  }
}

/** Rough function splitter: top-level `function`/arrow bodies by brace depth from each `function`/`=>` start. */
function functions(src) {
  const out = []
  const re = /(async\s+function\s+\w+|function\s+\w+|=>\s*\{)/g
  let m
  while ((m = re.exec(src))) {
    const open = src.indexOf("{", m.index)
    if (open < 0) continue
    let depth = 0
    let i = open
    for (; i < src.length; i++) {
      if (src[i] === "{") depth++
      else if (src[i] === "}" && --depth === 0) break
    }
    out.push({ start: open, body: src.slice(open, i + 1) })
  }
  return out
}

const findings = []
for (const root of roots.length ? roots : ["lib", "app"]) {
  for (const file of files(root)) {
    const src = readFileSync(file, "utf8")
    if (!/\.(update|upsert)\(/.test(src)) continue
    const seen = new Set()
    for (const fn of functions(src)) {
      // fields read in this function: `select: { field: true` or `x.field` after a findUnique/findFirst
      if (!/\.(findUnique|findFirst|findUniqueOrThrow|findFirstOrThrow)\(/.test(fn.body)) continue
      const read = new Set([...fn.body.matchAll(/(\w+)\s*:\s*true/g)].map((x) => x[1]).filter((f) => FIELD.test(f)))
      if (read.size === 0) continue
      for (const w of fn.body.matchAll(/\.(update|upsert)\(\s*\{[\s\S]*?data\s*:\s*\{([\s\S]*?)\}\s*,?\s*(?:select|include|\}\s*\))/g)) {
        const data = w[2]
        for (const a of data.matchAll(/(\w+)\s*:\s*([^,\n{}]+)/g)) {
          const field = a[1]
          const value = a[2].trim()
          if (!read.has(field)) continue
          if (!value) continue
          if (/^(true||null|undefined|\d+|"[^"]*"|'[^']*'|new Date\(\))$/.test(value)) continue
          const idx = src.indexOf(a[0], fn.start)
          const line = src.slice(0, idx).split("\n").length
          const lineText = src.split("\n")[line - 1] ?? ""
          const exempt = /\/\/\s*race-ok:\s*(\S.*)$/.exec(lineText)
          const key = `${file}:${line}:${field}`
          if (seen.has(key)) continue
          seen.add(key)
          // Confidence: HIGH only for the lost-update shape — the written value is ARITHMETIC (+ or −) on the field READ
          // FROM THE ROW just loaded (`row.field`, where `row = await …findUnique/findFirst(…)`), directly or through a
          // variable derived from it (`const next = locked.balanceCents - amount`). LOW otherwise: a check-then-write
          // (bid ≥ current, then current = bid) or a snapshot copied from another object (`settlement.totalCents`).
          const rows = [...fn.body.matchAll(/(?:const|let)\s+(\w+)\s*=\s*await\s+[\w.]+\.(?:findUnique|findFirst|findUniqueOrThrow|findFirstOrThrow)\(/g)].map((x) => x[1])
          const readExpr = new RegExp(`\\b(?:${rows.join("|") || "\\$never"})(?:\\?)?\\.${field}\\b`)
          const arith = (e) => /[+\-](?!>)/.test(e.replace(/\?\?/g, ""))
          const derived = new Set()
          for (const d of fn.body.matchAll(/(?:const|let)\s+(\w+)\s*=\s*([^;\n]+)/g)) if (readExpr.test(d[2]) && arith(d[2])) derived.add(d[1])
          const direct = readExpr.test(value) && arith(value)
          const viaDerived = [...derived].some((n) => new RegExp(`\\b${n}\\b`).test(value))
          const confidence = direct || viaDerived ? "high" : "low"
          findings.push({ file, line, field, value: value.slice(0, 60), confidence, exempt: exempt ? exempt[1] : null })
        }
      }
    }
  }
}

const open = findings.filter((f) => !f.exempt)
if (json) console.log(JSON.stringify({ mode: strict ? "strict" : "warn", findings }, null, 2))
else {
  for (const f of findings) console.log(`${f.exempt ? "EXEMPT" : f.confidence === "high" ? "HIGH  " : "low   "} ${f.file}:${f.line}  ${f.field} = ${f.value}${f.exempt ? `  (race-ok: ${f.exempt})` : ""}`)
  const high = open.filter((f) => f.confidence === "high").length
  console.log(`read-then-absolute-write: ${open.length} candidate(s) (${high} high confidence), ${findings.length - open.length} exempted — mode ${strict ? "strict" : "warn"}`)
}
// --strict blocks on HIGH-confidence candidates only (the low tier is for human triage).
process.exit(strict && open.some((f) => f.confidence === "high") ? 1 : 0)
