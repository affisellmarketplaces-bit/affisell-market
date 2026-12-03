import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { InvariantResult } from "@/lib/testing/resilience-oracle/invariants"

/** `affisell.resilience-oracle/v1` — one file per scenario, when ORACLE_REPORT_DIR is set. Returns the report. */
export function oracleReport(scenario: string, seed: number, invariants: InvariantResult[], counters: Record<string, unknown>) {
  let sha: string | null = null
  let dirty = true
  try {
    sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    dirty = execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" })
      .split("\n")
      .some((l) => l && !l.includes("node_modules"))
  } catch {
    /* no git */
  }
  const report = {
    schema: "affisell.resilience-oracle/v1",
    scenario,
    seed,
    sha: process.env.GITHUB_SHA ?? sha,
    dirty,
    ranAt: new Date(Date.now()).toISOString(),
    verdict: invariants.every((i) => i.count === 0) ? "PASS" : "FAIL",
    invariants,
    counters,
  }
  const dir = process.env.ORACLE_REPORT_DIR
  if (dir) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${scenario.replace(/\W+/g, "-")}.json`), JSON.stringify(report, null, 2))
  }
  return report
}
