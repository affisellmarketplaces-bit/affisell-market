#!/usr/bin/env node
/**
 * Creates the Medusa admin user without writing its password in the repository (SEC-03, 03/12/2026).
 *   MEDUSA_ADMIN_PASSWORD='…' [MEDUSA_ADMIN_EMAIL=admin@affisell.com] npm run user:create
 */
import { spawnSync } from "node:child_process"

const email = process.env.MEDUSA_ADMIN_EMAIL?.trim() || "admin@affisell.com"
const password = process.env.MEDUSA_ADMIN_PASSWORD ?? ""
if (password.length < 12) {
  console.error("MEDUSA_ADMIN_PASSWORD is required (12+ characters); it is never stored in the repository.")
  process.exit(2)
}
const r = spawnSync(process.execPath, ["scripts/with-env.mjs", "user", "-e", email, "-p", password], { stdio: "inherit" })
process.exit(r.status ?? 1)
