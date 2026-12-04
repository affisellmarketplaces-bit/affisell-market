import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

import {
  catalogDiffExitCode,
  type CatalogColumnRow,
  diffSchemaAgainstCatalog,
  parsePrismaSchemaTables,
} from "@/lib/db/schema-catalog-diff"

const SCHEMA = `
enum Role { ADMIN USER }
// comment model Fake { id String }
model User {
  id        String   @id @default(cuid())
  email     String   @unique
  role      Role     @default(USER)
  tags      String[]
  nick      String?  @map("nickname")
  orders    Order[]
  createdAt DateTime @default(now())
  @@index([email])
}
model Order {
  id     String @id
  userId String
  user   User   @relation(fields: [userId], references: [id])
  total  Int
  @@map("orders")
}
`

const row = (t: string, c: string, type: string, nullable: "YES" | "NO" = "NO", udt = ""): CatalogColumnRow => ({
  table_name: t,
  column_name: c,
  is_nullable: nullable,
  data_type: type,
  udt_name: udt,
})

const healthy: CatalogColumnRow[] = [
  row("User", "id", "text"),
  row("User", "email", "text"),
  row("User", "role", "USER-DEFINED", "NO", "Role"),
  row("User", "tags", "ARRAY", "YES", "_text"),
  row("User", "nickname", "text", "YES"),
  row("User", "createdAt", "timestamp without time zone"),
  row("orders", "id", "text"),
  row("orders", "userId", "text"),
  row("orders", "total", "integer"),
]

describe("parsePrismaSchemaTables", () => {
  it("honours @map / @@map, skips relation fields and comments, knows enums and lists", () => {
    const t = parsePrismaSchemaTables(SCHEMA)
    expect(t.map((x) => x.table)).toEqual(["User", "orders"])
    const user = t[0]!
    expect(user.columns.map((c) => c.name)).toEqual(["id", "email", "role", "tags", "nickname", "createdAt"])
    expect(user.columns.find((c) => c.name === "role")!.family).toBe("enum")
    expect(user.columns.find((c) => c.name === "tags")!.list).toBe(true)
    expect(user.columns.find((c) => c.name === "nickname")!.nullable).toBe(true)
    expect(t[1]!.columns.map((c) => c.name)).toEqual(["id", "userId", "total"])
  })

  it("reads the real schema: every model, @map honoured, the MIG-02 suspect present", () => {
    const t = parsePrismaSchemaTables(readFileSync("prisma/schema.prisma", "utf8"))
    const models = readFileSync("prisma/schema.prisma", "utf8").match(/^model\s+\w+\s*\{/gm)!.length
    expect(t.length).toBe(models)
    const ae = t.find((x) => x.model === "AdminAeCaptureSession")!
    expect(ae.columns.map((c) => c.name)).toEqual(["id", "productId", "result", "createdAt", "expiresAt"])
    expect(t.some((x) => x.columns.some((c) => c.name === "videoUsed"))).toBe(true) // @map("videoUsed")
  })
})

describe("diffSchemaAgainstCatalog", () => {
  const t = parsePrismaSchemaTables(SCHEMA)

  it("a database serving every model is clean (exit 0)", () => {
    const f = diffSchemaAgainstCatalog(t, healthy)
    expect(f).toEqual([])
    expect(catalogDiffExitCode(f)).toBe(0)
  })

  it("reports a missing table, a missing column, a type change and nullability drift", () => {
    const rows = healthy
      .filter((r) => r.table_name !== "orders")
      .filter((r) => r.column_name !== "email")
      .map((r) => (r.column_name === "createdAt" ? { ...r, data_type: "text" } : r))
      .map((r) => (r.column_name === "id" ? { ...r, is_nullable: "YES" as const } : r))
      .map((r) => (r.column_name === "nickname" ? { ...r, is_nullable: "NO" as const } : r))
    const f = diffSchemaAgainstCatalog(t, rows)
    expect(f).toEqual(
      expect.arrayContaining([
        { kind: "missing_table", model: "Order", table: "orders", severity: "critical" },
        { kind: "missing_column", table: "User", column: "email", severity: "critical" },
        { kind: "type_mismatch", table: "User", column: "createdAt", expected: "timestamp", actual: "text", severity: "high" },
        { kind: "nullable_in_db", table: "User", column: "id", severity: "medium" },
        { kind: "required_in_db", table: "User", column: "nickname", severity: "high" },
      ]),
    )
    expect(catalogDiffExitCode(f)).toBe(2)
  })

  it("medium only → exit 1", () => {
    const rows = healthy.map((r) => (r.column_name === "total" ? { ...r, is_nullable: "YES" as const } : r))
    expect(catalogDiffExitCode(diffSchemaAgainstCatalog(t, rows))).toBe(1)
  })
})
