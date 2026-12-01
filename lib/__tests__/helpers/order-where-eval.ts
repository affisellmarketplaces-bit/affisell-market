/**
 * In-memory evaluator for the subset of Prisma `OrderWhereInput` used by the guarded order writers
 * (`lib/orders/order-write-guard.ts`): equality / null, `in`, `notIn`, `AND`, `NOT`, `OR`. Anything else throws, so a
 * guard that starts using an operator this evaluator does not know cannot pass its proof by accident.
 * Semantics follow PostgreSQL on NON-NULL columns (status, paymentSettlementStatus); `shippedAt` / `trackingNumber`
 * are compared with `null` only.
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

/** Fake `db.order.updateMany` over in-memory rows; `beforeEach(call)` lets a test land a concurrent write first. */
export function fakeOrderDb(rows: Row[], beforeEach?: (callIndex: number, rows: Row[]) => void) {
  const calls: Array<{ where: Record<string, unknown>; data: Record<string, unknown>; count: number }> = []
  return {
    calls,
    order: {
      async updateMany(raw: unknown) {
        const args = raw as { where?: unknown; data: unknown }
        beforeEach?.(calls.length, rows)
        const where = (args.where ?? {}) as Record<string, unknown>
        const data = args.data as Record<string, unknown>
        let count = 0
        for (const row of rows) {
          if (!matchesWhere(row, where)) continue
          for (const [k, v] of Object.entries(data)) {
            if (v !== null && typeof v === "object" && !(v instanceof Date)) throw new Error(`fake db: unsupported update op on ${k}`)
            if (v !== undefined) row[k] = v
          }
          count += 1
        }
        calls.push({ where, data, count })
        return { count }
      },
    },
  }
}
