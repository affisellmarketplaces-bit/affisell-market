/**
 * In-memory evaluator for the subset of Prisma `OrderWhereInput` used by the guarded order writers
 * (`lib/orders/order-write-guard.ts`): equality / null, `in`, `notIn`, `equals`, `not`, `AND`, `NOT`, `OR`. Anything
 * else throws, so a guard that starts using an operator this evaluator does not know cannot pass its proofs by accident.
 * Pure. Used by the equivalence proof, the unit tests and the race simulator (`race-simulation.ts`); the real-database
 * test (`order-shipment-race-db.test.ts`) checks the same clauses on PostgreSQL.
 * Semantics follow PostgreSQL on NON-NULL columns (status, paymentSettlementStatus).
 */
export type Row = Record<string, unknown>

function matchField(value: unknown, cond: unknown): boolean {
  if (cond === null || typeof cond !== "object" || cond instanceof Date) return value === cond
  const c = cond as Record<string, unknown>
  for (const [op, arg] of Object.entries(c)) {
    if (op === "in") {
      if (!(arg as unknown[]).includes(value)) return false
    } else if (op === "notIn") {
      if ((arg as unknown[]).includes(value)) return false
    } else if (op === "equals") {
      if (value !== arg) return false
    } else if (op === "not") {
      if (matchField(value, arg)) return false
    } else {
      throw new Error(`order-where-eval: unsupported operator ${op}`)
    }
  }
  return true
}

export function matchesWhere(row: Row, where: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (cond === undefined) continue
    if (key === "AND") {
      const list = Array.isArray(cond) ? cond : [cond]
      if (!list.every((w) => matchesWhere(row, w as Record<string, unknown>))) return false
    } else if (key === "OR") {
      if (!(cond as Record<string, unknown>[]).some((w) => matchesWhere(row, w))) return false
    } else if (key === "NOT") {
      const list = Array.isArray(cond) ? cond : [cond]
      if (list.some((w) => matchesWhere(row, w as Record<string, unknown>))) return false
    } else if (!matchField(row[key], cond)) {
      return false
    }
  }
  return true
}
