import { describe, expect, it, vi } from "vitest"

import { effectiveRole, parseAdminAllowlist } from "@/lib/admin-allowlist"

describe("admin allowlist", () => {
  it("unset or empty: the database role decides", () => {
    expect(parseAdminAllowlist(undefined)).toBeNull()
    expect(parseAdminAllowlist(" , ")).toBeNull()
    expect(effectiveRole("ADMIN", "a@x.com", {})).toBe("ADMIN")
  })
  it("set: only listed e-mails (trimmed, case-insensitive) keep ADMIN; others become CUSTOMER", () => {
    const env = { ADMIN_EMAIL_ALLOWLIST: " Ops@Affisell.com ,b@x.com" }
    expect(effectiveRole("ADMIN", "ops@affisell.com", env)).toBe("ADMIN")
    expect(effectiveRole("ADMIN", "admin@affisell.io", env)).toBe("CUSTOMER")
    expect(effectiveRole("ADMIN", undefined, env)).toBe("CUSTOMER")
  })
  it("never grants or changes a non-admin role", () => {
    const env = { ADMIN_EMAIL_ALLOWLIST: "s@x.com" }
    for (const role of ["SUPPLIER", "AFFILIATE", "CUSTOMER", "AGENT"]) expect(effectiveRole(role, "s@x.com", env)).toBe(role)
  })

  it("set but unusable (no e-mail, e.g. a typo): the database role decides, and a warning says the second key is off", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    expect(effectiveRole("ADMIN", "a@x.com", { ADMIN_EMAIL_ALLOWLIST: "yes" })).toBe("ADMIN")
    expect(warn).toHaveBeenCalledWith("[admin-allowlist]", expect.objectContaining({ result: "allowlist_set_but_unusable" }))
    warn.mockRestore()
  })
})
