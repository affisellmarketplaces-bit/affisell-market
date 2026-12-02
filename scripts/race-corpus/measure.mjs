#!/usr/bin/env node
/** Precision / recall of the HIGH tier on the labelled corpus (and the list on the real code). Exit 1 below targets. */
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"

const dir = mkdtempSync(join(tmpdir(), "race-corpus-"))
mkdirSync(join(dir, "c"))
const labels = {}
for (const f of readdirSync("scripts/race-corpus").filter((f) => f.endsWith(".ts.txt"))) {
  const name = f.replace(/\.txt$/, "")
  writeFileSync(join(dir, "c", name), readFileSync(join("scripts/race-corpus", f), "utf8"))
  labels[name] = f.startsWith("pos-")
}
const out = JSON.parse(execFileSync("node", ["scripts/check-read-then-write.mjs", "--json", join(dir, "c")], { encoding: "utf8" }))
const high = new Set(out.findings.filter((f) => f.confidence === "high").map((f) => f.file.split("/").pop()))
let tp = 0, fp = 0, fn = 0
for (const [name, pos] of Object.entries(labels)) {
  if (pos && high.has(name)) tp++
  else if (!pos && high.has(name)) fp++
  else if (pos) fn++
}
const precision = tp + fp ? tp / (tp + fp) : 1
const recall = tp + fn ? tp / (tp + fn) : 1
console.log(JSON.stringify({ corpus: Object.keys(labels).length, tp, fp, fn, precision, recall }))
process.exit(precision >= 0.8 && recall >= 0.8 ? 0 : 1)
