/**
 * In-memory `Order` table for the step-4 writer tests: every `updateMany` / `count` EVALUATES the real Prisma `where`
 * built by the writer (`matchesWhere`, same evaluator as the equivalence proof), so a guard that is dropped or weakened
 * changes the outcome — the tests do not trust the shape of the call. Hooks let a test land a refund / cancellation at a
 * precise point (between the writer's read and its write). Not a database: isolation / locking are proven on
 * PostgreSQL by `order-writers-step4-db.test.ts` and `scripts/sql/test-step4-writers-race.ts`.
 */
import { matchesWhere, type Row } from "@/lib/orders/where-eval"

export type FakeOrderDb = ReturnType<typeof createFakeOrderDb>

export function baseOrderRow(over: Row = {}): Row {
  return {
    id: "o1",
    supplierId: "sup_1",
    affiliateId: "aff_1",
    buyerUserId: "buyer_1",
    status: "paid",
    paymentSettlementStatus: "PAID",
    shippedAt: null,
    fulfilledAt: null,
    trackingNumber: null,
    trackingCarrier: null,
    trackingLockedAt: null,
    fulfillmentStatus: "UNFULFILLED",
    supplierOrderId: null,
    supplierPreparingAt: null,
    shippingAddress: null,
    customerEmail: "buyer@example.test",
    medusaOrderId: null,
    product: { name: "Lamp" },
    supplier: { id: "sup_1" },
    ...over,
  }
}

export function createFakeOrderDb() {
  const state = {
    rows: new Map<string, Row>(),
    notifications: [] as Array<Record<string, unknown>>,
    statements: [] as Array<{ where: Record<string, unknown>; data: Record<string, unknown>; count: number }>,
  }
  const copy = (r: Row | undefined) => (r ? { ...r } : null)
  const order = {
    findFirst: async ({ where }: { where: Record<string, unknown> }) => copy([...state.rows.values()].find((r) => matchesWhere(r, stripRelations(where)))),
    findUnique: async ({ where }: { where: { id: string } }) => copy(state.rows.get(where.id)),
    findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
      const r = state.rows.get(where.id)
      if (!r) throw new Error("not found")
      return { ...r }
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      let count = 0
      for (const r of state.rows.values()) {
        if (matchesWhere(r, where)) {
          Object.assign(r, data)
          count += 1
        }
      }
      state.statements.push({ where, data, count })
      return { count }
    },
    count: async ({ where }: { where: Record<string, unknown> }) => [...state.rows.values()].filter((r) => matchesWhere(r, where)).length,
    // An unconditional write must never be used by a migrated writer: make it loud.
    update: async () => {
      throw new Error("unconditional order.update used")
    },
  }
  const notification = {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      state.notifications.push(data)
      return data
    },
    updateMany: async () => ({ count: 0 }),
  }
  const client = {
    order,
    notification,
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(client),
  }
  return { state, client, row: (id = "o1") => state.rows.get(id)!, seed: (r: Row) => state.rows.set(String(r.id), r) }
}

function stripRelations(where: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(where)) if (k !== "include" && k !== "select") out[k] = v
  return out
}
