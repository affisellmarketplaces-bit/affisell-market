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
writeFileSync(reportPath, JSON.stringify({ sha: process.env.GITHUB_SHA ?? null, results }, null, 2))
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### PostgreSQL harnesses (${results.length})\n\n| File | Result | ms | Last line |\n|---|---|---|---|\n`
    + results.map((r) => `| ${r.file} | ${r.exit === 0 ? "✅" : "❌"} | ${r.ms} | ${r.summary.replace(/\|/g, "\\|")} |`).join("\n") + "\n")
}
const failed = results.filter((r) => r.exit !== 0)
console.log(`${results.length - failed.length}/${results.length} harnesses passed`)
process.exit(failed.length === 0 ? 0 : 1)
