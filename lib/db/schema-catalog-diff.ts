/**
 * MIG-02 — what does a REAL database lack compared with `prisma/schema.prisma`?
 *
 * The CI replays the migration history and diffs it against the schema; that says what the HISTORY lacks. Whether
 * PRODUCTION lacks it too is a different question (production was partly built outside the history): a model with no
 * table in production is a 500 waiting for its first request (e.g. `AdminAeCaptureSession`, used by the AliExpress
 * capture of the supplier wizard, is created by no migration).
 *
 * Pure: parses the schema text, compares it with catalogue rows read elsewhere (information_schema, read-only).
 * Scope: tables and columns of every model (names honour @map / @@map), nullability, and the type family.
 * Indexes and defaults are out of scope (the CI drift report covers them on the replayed history).
 */

export type ExpectedColumn = { name: string; nullable: boolean; family: TypeFamily; list: boolean }
export type ExpectedTable = { model: string; table: string; columns: ExpectedColumn[] }

export type TypeFamily = "text" | "int" | "bigint" | "float" | "decimal" | "bool" | "timestamp" | "json" | "bytes" | "enum"

const SCALARS: Record<string, TypeFamily> = {
  String: "text",
  Int: "int",
  BigInt: "bigint",
  Float: "float",
  Decimal: "decimal",
  Boolean: "bool",
  DateTime: "timestamp",
  Json: "json",
  Bytes: "bytes",
}

/** Parses models / enums out of a Prisma schema. Relation fields (type = another model) carry no column. */
export function parsePrismaSchemaTables(schema: string): ExpectedTable[] {
  const text = schema.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "")
  const enums = new Set([...text.matchAll(/^enum\s+(\w+)\s*\{/gm)].map((m) => m[1]!))
  const tables: ExpectedTable[] = []
  for (const m of text.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const model = m[1]!
    const body = m[2]!
    const tableMap = body.match(/@@map\(\s*"([^"]+)"\s*\)/)
    const columns: ExpectedColumn[] = []
    for (const raw of body.split("\n")) {
      const line = raw.trim()
      if (!line || line.startsWith("@@")) continue
      const fm = line.match(/^(\w+)\s+(\w+)(\[\])?(\?)?(\s|$)/)
      if (!fm) continue
      const [, name, type, list, optional] = fm
      const family = SCALARS[type!] ?? (enums.has(type!) ? "enum" : null)
      if (!family) continue // relation field: no column
      if (/@ignore\b/.test(line)) continue
      const colMap = line.match(/@map\(\s*"([^"]+)"\s*\)/)
      columns.push({ name: colMap?.[1] ?? name!, nullable: Boolean(optional), family, list: Boolean(list) })
    }
    tables.push({ model, table: tableMap?.[1] ?? model, columns })
  }
  return tables
}

export type CatalogColumnRow = { table_name: string; column_name: string; is_nullable: "YES" | "NO"; data_type: string; udt_name: string }

function familyOf(row: CatalogColumnRow): TypeFamily | "array" | "other" {
  const t = row.data_type.toLowerCase()
  if (t === "array") return "array"
  if (t === "text" || t === "character varying" || t === "character" || t === "uuid") return "text"
  if (t === "integer" || t === "smallint") return "int"
  if (t === "bigint") return "bigint"
  if (t === "double precision" || t === "real") return "float"
  if (t === "numeric") return "decimal"
  if (t === "boolean") return "bool"
  if (t.startsWith("timestamp") || t === "date") return "timestamp"
  if (t === "jsonb" || t === "json") return "json"
  if (t === "bytea") return "bytes"
  if (t === "user-defined") return "enum"
  return "other"
}

export type CatalogFinding =
  | { kind: "missing_table"; model: string; table: string; severity: "critical" }
  | { kind: "missing_column"; table: string; column: string; severity: "critical" }
  | { kind: "type_mismatch"; table: string; column: string; expected: string; actual: string; severity: "high" }
  /** Schema says required, database allows NULL: the app may read a null it does not expect. */
  | { kind: "nullable_in_db"; table: string; column: string; severity: "medium" }
  /** Schema says optional, database refuses NULL: a write of null fails. */
  | { kind: "required_in_db"; table: string; column: string; severity: "high" }

export function diffSchemaAgainstCatalog(expected: ExpectedTable[], rows: CatalogColumnRow[]): CatalogFinding[] {
  const byTable = new Map<string, Map<string, CatalogColumnRow>>()
  for (const r of rows) {
    if (!byTable.has(r.table_name)) byTable.set(r.table_name, new Map())
    byTable.get(r.table_name)!.set(r.column_name, r)
  }
  const out: CatalogFinding[] = []
  for (const t of expected) {
    const cols = byTable.get(t.table)
    if (!cols) {
      out.push({ kind: "missing_table", model: t.model, table: t.table, severity: "critical" })
      continue
    }
    for (const c of t.columns) {
      const row = cols.get(c.name)
      if (!row) {
        out.push({ kind: "missing_column", table: t.table, column: c.name, severity: "critical" })
        continue
      }
      const actual = familyOf(row)
      const ok = c.list ? actual === "array" : actual === c.family
      if (!ok) {
        out.push({
          kind: "type_mismatch",
          table: t.table,
          column: c.name,
          expected: c.list ? `${c.family}[]` : c.family,
          actual: row.data_type === "USER-DEFINED" ? row.udt_name : row.data_type,
          severity: "high",
        })
      }
      if (!c.nullable && !c.list && row.is_nullable === "YES") {
        out.push({ kind: "nullable_in_db", table: t.table, column: c.name, severity: "medium" })
      }
      if (c.nullable && row.is_nullable === "NO") {
        out.push({ kind: "required_in_db", table: t.table, column: c.name, severity: "high" })
      }
    }
  }
  return out
}

/** 0 = the database serves every model of the schema · 1 = medium only · 2 = critical/high. */
export function catalogDiffExitCode(findings: CatalogFinding[]): 0 | 1 | 2 {
  if (findings.some((f) => f.severity === "critical" || f.severity === "high")) return 2
  return findings.length > 0 ? 1 : 0
}
