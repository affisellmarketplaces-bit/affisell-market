import { readFileSync, readdirSync } from "node:fs"
import { describe, expect, it } from "vitest"

const DIR = "20260801205900_sponsor_campaign_baseline"
const SQL = readFileSync(`prisma/migrations/${DIR}/migration.sql`, "utf8")
const SCHEMA = readFileSync("prisma/schema.prisma", "utf8")

function modelScalarColumns(model: string): string[] {
  const body = SCHEMA.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`))?.[1] ?? ""
  return body
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[a-zA-Z]\w*\s+(String|Int|Boolean|DateTime)\??(\s|$)/.test(l))
    .map((l) => l.split(/\s+/)[0])
}

describe("MIG-01 — SponsorCampaign baseline migration", () => {
  it("runs before the first migration that alters SponsorCampaign", () => {
    const names = readdirSync("prisma/migrations").filter((n) => /^\d{14}_/.test(n)).sort()
    expect(names.indexOf(DIR)).toBeGreaterThanOrEqual(0)
    expect(names.indexOf(DIR)).toBeLessThan(names.indexOf("20260801210000_sponsor_success_fee"))
  })

  it("creates every column the Prisma model declares", () => {
    const cols = modelScalarColumns("SponsorCampaign")
    expect(cols.length).toBeGreaterThan(15)
    for (const c of cols) expect(SQL).toContain(`"${c}"`)
  })

  it("never hides a drift behind IF NOT EXISTS: a pre-existing table is checked column by column", () => {
    const checked = [...SQL.matchAll(/\['(\w+)','[a-z ]+'\]/g)].map((m) => m[1])
    const expected = modelScalarColumns("SponsorCampaign").filter(
      (c) => c !== "billingMode" && c !== "accruedFeeCents", // added by 20260801210000
    )
    expect(new Set(checked)).toEqual(new Set(expected))
    expect(SQL).toMatch(/RAISE EXCEPTION 'MIG-01: "SponsorCampaign"\."%" is missing/)
    expect(SQL).toMatch(/RAISE EXCEPTION 'MIG-01: "SponsorCampaign"\."%" is % \(expected %\)/)
  })

  it("declares every index and foreign key of the model", () => {
    for (const name of [
      "SponsorCampaign_stripeCheckoutSessionId_key",
      "SponsorCampaign_stripePaymentIntentId_key",
      "SponsorCampaign_status_endsAt_idx",
      "SponsorCampaign_affiliateProductId_status_idx",
      "SponsorCampaign_productId_status_payerRole_idx",
      "SponsorCampaign_billingMode_status_idx",
      "SponsorCampaign_payerUserId_fkey",
      "SponsorCampaign_productId_fkey",
      "SponsorCampaign_affiliateProductId_fkey",
    ])
      expect(SQL).toContain(`"${name}"`)
  })

  it("never touches the migration journal", () => {
    expect(SQL).not.toMatch(/_prisma_migrations/)
  })
})
