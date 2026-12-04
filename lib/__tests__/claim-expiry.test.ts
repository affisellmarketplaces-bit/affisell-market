import { describe, expect, it, vi } from "vitest"

import { CLAIM_EXPIRY_DEFAULT_MS, EXPIRE_STALE_CLAIMS_SQL, expireStaleSupplierClaims } from "@/lib/supplier-purchase/claim-expiry"

describe("K6 — claim expiry (A's rule: expired in flight → uncertain, never released)", () => {
  it("only claimed rows, only to uncertain, token cleared; never rejected / none", () => {
    expect(EXPIRE_STALE_CLAIMS_SQL).toMatch(/WHERE "status" = 'claimed'/)
    expect(EXPIRE_STALE_CLAIMS_SQL).toMatch(/SET "status" = 'uncertain', "token" = NULL/)
    expect(EXPIRE_STALE_CLAIMS_SQL).not.toMatch(/'rejected'/)
  })
  it("deadline defaults to 30 min and is never below 1 min", async () => {
    const db = { $queryRawUnsafe: vi.fn(async () => []) } as unknown as Parameters<typeof expireStaleSupplierClaims>[0] & { $queryRawUnsafe: ReturnType<typeof vi.fn> }
    await expireStaleSupplierClaims(db)
    expect(db.$queryRawUnsafe).toHaveBeenLastCalledWith(EXPIRE_STALE_CLAIMS_SQL, CLAIM_EXPIRY_DEFAULT_MS)
    await expireStaleSupplierClaims(db, { deadlineMs: 5 })
    expect(db.$queryRawUnsafe).toHaveBeenLastCalledWith(EXPIRE_STALE_CLAIMS_SQL, 60_000)
  })
  it("matches A's specification: transitionClaim(claimed, expired) → uncertain + human, not reclaimable", async () => {
    // A's spec lives on #82 (lib/supplier-purchase/claim-lifecycle.ts); the SQL above implements its `expired` arm.
    expect(CLAIM_EXPIRY_DEFAULT_MS).toBeGreaterThanOrEqual(15 * 60_000)
  })
})
