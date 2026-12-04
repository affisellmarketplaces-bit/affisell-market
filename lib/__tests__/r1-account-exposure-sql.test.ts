import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

/**
 * The R1 reports are meant to be pasted into a production SQL console by the owner. They must stay read-only and
 * must never print a credential: no write statement, no password / token / key column in the output.
 */
const ROOT = join(__dirname, "..", "..")
const FILES = ["scripts/sql/r1-account-exposure-status.sql", "scripts/sql/r1-account-exposure-status.single.sql"]
const strip = (sql: string) => sql.replace(/--[^\n]*/g, "")

describe.each(FILES)("%s", (file) => {
  const sql = strip(readFileSync(join(ROOT, file), "utf8"))

  it("contains no write or DDL statement", () => {
    expect(sql).not.toMatch(/\b(insert|update|delete|merge|truncate|alter|drop|create|grant|revoke|copy|call|do)\b/i)
  })

  it("never selects a hash, token or key value — only presence, counts and dates", () => {
    expect(sql).not.toMatch(/"tokenHash"|"prefix"|\bu\.password\s+AS\b/i)
    for (const m of sql.matchAll(/\bpassword\b[^,\n]*/gi)) {
      expect(m[0]).toMatch(/password\s+(IS (NOT )?NULL|(NOT )?LIKE 'locked-%')/i)
    }
  })

  it("covers the nine exposed accounts", () => {
    for (const e of ["admin@affisell.io", "supplier@affisell.io", "gate-legacy@affisell.com", "affiliate-test@affisell.com"]) {
      expect(sql).toContain(`'${e}'`)
    }
    expect(sql.match(/'[a-z-]+@affisell\.(com|io)'/g)?.length).toBe(9)
  })
})

it("the multi-statement report runs inside a read-only transaction and rolls back", () => {
  const sql = strip(readFileSync(join(ROOT, FILES[0]!), "utf8"))
  expect(sql).toMatch(/BEGIN TRANSACTION READ ONLY;/)
  expect(sql.trim()).toMatch(/ROLLBACK;$/)
})

it("the single-statement report is exactly one SELECT", () => {
  const sql = strip(readFileSync(join(ROOT, FILES[1]!), "utf8")).trim()
  expect(sql).toMatch(/^WITH\b/i)
  expect(sql.split(";").filter((s) => s.trim()).length).toBe(1)
})
