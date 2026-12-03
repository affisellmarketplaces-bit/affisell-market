#!/usr/bin/env node
/**
 * Runs EVERY PostgreSQL harness of the checked-out tree (scripts/sql/test-*.ts and test-*.sh), each against a FRESH
 * copy of a template database that holds the full schema. One result per file (exit code, duration, last line),
 * written to a JSON report and to the GitHub step summary. Exit 1 if any harness fails — a red job is a red job.
 * Local / CI throwaway databases only: refuses any PGHOST that is not a local socket or localhost.
 *
 *   PGHOST=127.0.0.1 PGUSER=postgres TEMPLATE_DB=affi node scripts/sql/run-all-harnesses.mjs [--report path]
 */
import { execFileSync, spawnSync } from "node:child_process"
import { appendFileSync, readdirSync, writeFileSync } from "node:fs"

if (!/^(\/|localhost$|127\.0\.0\.1$)/.test(process.env.PGHOST ?? "")) {
  console.error("refused: PGHOST must be a local socket dir or localhost")
  process.exit(2)
}
const template = process.env.TEMPLATE_DB ?? "affi"
const reportPath = process.argv.includes("--report") ? process.argv[process.argv.indexOf("--report") + 1] : "harness-report.json"
const psql = (sql) => execFileSync("psql", ["-qAtX", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c", sql], { encoding: "utf8" })
/** Harnesses that need the React Server condition (they import `server-only` modules). */
const NEEDS_SERVER_CONDITION = new Set(["test-supplier-purchase-engine-race.ts"])

const files = readdirSync("scripts/sql").filter((f) => /^test-.*\.(ts|sh)$/.test(f)).sort()
const results = []
for (const f of files) {
  const db = `h_${f.replace(/\W/g, "_").slice(0, 40)}`
  psql(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)
  psql(`CREATE DATABASE ${db} TEMPLATE ${template}`)
  const t0 = Date.now()
  const args = f.endsWith(".sh")
    ? ["bash", [`scripts/sql/${f}`]]
    : ["npx", ["tsx", ...(NEEDS_SERVER_CONDITION.has(f) ? ["--conditions=react-server"] : []), "--tsconfig", "tsconfig.json", `scripts/sql/${f}`]]
  const r = spawnSync(args[0], args[1], { encoding: "utf8", env: { ...process.env, PGDATABASE: db, BASE_DB: template }, timeout: 600_000 })
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n")
  const summary = [...out].reverse().find((l) => /ALL|PASS|FAIL|passed|failed/i.test(l)) ?? out.at(-1) ?? ""
  results.push({ file: f, exit: r.status, ms: Date.now() - t0, summary: summary.slice(0, 160) })
  console.log(`${r.status === 0 ? "PASS" : "FAIL"}  ${f}  (${Date.now() - t0} ms)  ${summary.slice(0, 120)}`)
  if (r.status !== 0) console.log(out.slice(-25).join("\n"))
  psql(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`)
}
/**
 * Evidence for session E's ledger (registre central, échelle L1–L7): every result is tied to the EXACT tree it ran on.
 * `level` is what this run can prove by itself — L3 (test passed on this SHA) on a clean tree; a dirty tree proves
 * nothing about any commit (`L0-dirty`). L4 is NEVER claimed here: it needs the GitHub API to observe a green job on
 * this SHA (`ci` carries the run id so the ledger can check it).
 */
const git = (...a) => {
  try {
    return execFileSync("git", a, { encoding: "utf8" }).trim()
  } catch {
    return null
  }
}
const sha = process.env.GITHUB_SHA ?? git("rev-parse", "HEAD")
const dirty = (git("status", "--porcelain", "--untracked-files=no") ?? "x").split("\n").filter((l) => l && !/node_modules/.test(l)).length > 0
/** Scenario ids of the central ledger (registre E §8) ↔ harness files, so ledger rows are derived, not retyped. */
const LEDGER_SCENARIOS = {
  "test-agent-balance-race.ts": "S1",
  "test-supplier-purchase-order-fence.ts": "S2",
  "test-step4-writers-race.ts": "S3",
  "test-uncertain-reconciler.ts": "S4",
  "test-order-shipment-race.ts": "S6",
  "test-inbox-outbox.ts": "S7",
  "test-autods-progress-race.ts": "S8a",
  "test-reconciliation.ts": "S8b",
  "test-autods-c7-block.ts": "S9",
}
const level = !sha ? "L0-unknown-sha" : dirty ? "L0-dirty" : "L3"
writeFileSync(
  reportPath,
  JSON.stringify(
    {
      schema: "affisell.harness-evidence/v1",
      sha,
      dirty,
      level,
      ranAt: new Date().toISOString(),
      ci: process.env.GITHUB_RUN_ID ? { runId: process.env.GITHUB_RUN_ID, workflow: process.env.GITHUB_WORKFLOW ?? null } : null,
      pg: psql("SHOW server_version").trim(),
      node: process.version,
      results: results.map((r) => ({ ...r, scenario: LEDGER_SCENARIOS[r.file] ?? null, level: r.exit === 0 ? level : "FAIL" })),
    },
    null,
    2,
  ),
)
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### PostgreSQL harnesses (${results.length})\n\n| File | Result | ms | Last line |\n|---|---|---|---|\n`
    + results.map((r) => `| ${r.file} | ${r.exit === 0 ? "✅" : "❌"} | ${r.ms} | ${r.summary.replace(/\|/g, "\\|")} |`).join("\n") + "\n")
}
const failed = results.filter((r) => r.exit !== 0)
console.log(`${results.length - failed.length}/${results.length} harnesses passed`)
process.exit(failed.length === 0 ? 0 : 1)
