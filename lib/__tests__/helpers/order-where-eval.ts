import { matchesWhere, type Row } from "@/lib/orders/where-eval"

export { matchesWhere, type Row }

/** Fake `db.order.updateMany` over in-memory rows; `beforeEach(call)` lets a test land a concurrent write first. */
export function fakeOrderDb(rows: Row[], beforeEach?: (callIndex: number, rows: Row[]) => void, opts: { withCount?: boolean } = {}) {
  const calls: Array<{ where: Record<string, unknown>; data: Record<string, unknown>; count: number }> = []
  return {
    calls,
    reads: 0,
    order: {
      ...(opts.withCount
        ? {
            async count(raw: unknown) {
              const args = raw as { where?: Record<string, unknown> }
              return rows.filter((r) => matchesWhere(r, args.where ?? {})).length
            },
          }
        : {}),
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
