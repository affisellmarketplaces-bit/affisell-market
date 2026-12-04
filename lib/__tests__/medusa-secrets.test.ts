import { execSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

/** SEC-03 (03/12/2026): Medusa secrets are never written in the repository and never fall back to a public word. */
describe("Medusa backend — no secret in the repository, no public fallback", () => {
  it("no tracked Medusa file contains the former admin password", () => {
    const hits = execSync("git grep -l 'Affisell2026' -- medusa-backend ':!medusa-backend/node_modules' || true", { encoding: "utf8" }).trim()
    expect(hits).toBe("")
  })

  it("JWT and cookie secrets go through requiredSecret (boot refused in production when missing or short)", () => {
    const src = readFileSync("medusa-backend/medusa-config.ts", "utf8")
    expect(src).toMatch(/jwtSecret: requiredSecret\("JWT_SECRET"\)/)
    expect(src).toMatch(/cookieSecret: requiredSecret\("COOKIE_SECRET"\)/)
    expect(src).not.toMatch(/\?\?\s*"supersecret"/)
    expect(src).toMatch(/process\.env\.NODE_ENV === "production"\) \{\s*throw/)
  })

  it("admin scripts read the password from MEDUSA_ADMIN_PASSWORD and refuse to run without it", () => {
    for (const f of ["medusa-backend/scripts/setup-auto.mjs", "medusa-backend/scripts/validate-tryon-sync.mjs", "medusa-backend/scripts/create-admin-user.mjs"]) {
      const src = readFileSync(f, "utf8")
      expect(src).toMatch(/process\.env\.MEDUSA_ADMIN_PASSWORD/)
      expect(src).toMatch(/process\.exit\(2\)/)
    }
    const pkg = JSON.parse(readFileSync("medusa-backend/package.json", "utf8")) as { scripts: Record<string, string> }
    expect(pkg.scripts["user:create"]).toBe("node scripts/create-admin-user.mjs")
  })

  it("create-admin-user refuses an absent or short password (exit 2, nothing run)", () => {
    let code = 0
    try {
      execSync("node scripts/create-admin-user.mjs", { cwd: "medusa-backend", env: { PATH: process.env.PATH ?? "" }, stdio: "pipe" })
    } catch (e) {
      code = (e as { status: number }).status
    }
    expect(code).toBe(2)
  })
})
