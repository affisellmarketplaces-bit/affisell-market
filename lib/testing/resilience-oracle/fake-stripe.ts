/** Deterministic, fault-injecting Stripe double (see README). Shapes follow the real SDK where the code reads them. */
export type Fault = "ok" | "lost_response" | "error_before" | "slow"
export type FakeTransfer = { id: string; orderId: string; role: string; amount: number; destination: string; transferGroup: string | null; createdAt: number; currency?: string }
export type FakeStripeState = {
  transfers: FakeTransfer[]
  keys: Map<string, { body: string; id: string; at: number }>
  refundsByCharge: Map<string, Array<{ id: string; amount: number; status: string; orderId: string }>>
  seed: number
  faultRate: number
  /** Positive control: `transfers.list` answers nothing from this instant (Date.now()). */
  listBlindAfter: number | null
  /** transfer_group values whose list call fails (ambiguous Stripe). */
  listFailGroups: Set<string>
  reversals: Array<{ id: string; transferId: string; amount: number }>
  /** Transfers whose reversal fails (Stripe error) — recovery failure scenarios. */
  reversalFailIds: Set<string>
  counters: { create: number; lost: number; errorBefore: number; slow: number; idempotentReplay: number; idempotencyMismatch: number }
}
export const IDEMPOTENCY_WINDOW_MS = 24 * 3600 * 1000

export function newFakeStripeState(seed = 1, faultRate = 0): FakeStripeState {
  return {
    transfers: [],
    keys: new Map(),
    refundsByCharge: new Map(),
    seed,
    faultRate,
    listBlindAfter: null,
    listFailGroups: new Set(),
    reversals: [],
    reversalFailIds: new Set(),
    counters: { create: 0, lost: 0, errorBefore: 0, slow: 0, idempotentReplay: 0, idempotencyMismatch: 0 },
  }
}

function rnd(s: FakeStripeState) {
  s.seed = (s.seed * 1664525 + 1013904223) >>> 0
  return s.seed / 2 ** 32
}
function pickFault(s: FakeStripeState): Fault {
  const r = rnd(s)
  if (r > s.faultRate) return "ok"
  return r < s.faultRate / 3 ? "lost_response" : r < (2 * s.faultRate) / 3 ? "error_before" : "slow"
}
const stripeError = (type: string, statusCode?: number) => Object.assign(new Error(type), { type, statusCode })
const iter = <T>(items: T[]) => ({ async *[Symbol.asyncIterator]() { for (const i of items) yield i } })

export function fakeStripeClient(s: FakeStripeState) {
  return {
    paymentIntents: { retrieve: async (id: string) => ({ id, status: "succeeded", latest_charge: `ch_${id}` }) },
    accounts: { retrieve: async () => ({ capabilities: { transfers: "active" } }) },
    charges: { retrieve: async (id: string) => ({ id, status: "succeeded", captured: true, disputed: false, currency: "eur" }) },
    refunds: {
      list: (q: { charge: string }) =>
        iter((s.refundsByCharge.get(q.charge) ?? []).map((r) => ({ id: r.id, amount: r.amount, status: r.status, metadata: { orderId: r.orderId } }))),
    },
    disputes: { list: () => iter([]) },
    transfers: {
      createReversal: async (transferId: string, params: { amount?: number }, opts?: { idempotencyKey?: string }) => {
        const key = `rev:${opts?.idempotencyKey ?? `${transferId}:${s.reversals.length}`}`
        const seen = s.keys.get(key)
        if (seen) return { id: seen.id, amount: params.amount }
        const t = s.transfers.find((x) => x.id === transferId)
        if (!t) throw stripeError("StripeInvalidRequestError", 404)
        if (s.reversalFailIds.has(transferId)) throw stripeError("StripeAPIError", 500)
        const already = s.reversals.filter((r) => r.transferId === transferId).reduce((n, r) => n + r.amount, 0)
        const amount = Math.min(params.amount ?? t.amount, t.amount - already)
        if (amount <= 0) throw stripeError("StripeInvalidRequestError", 400)
        const id = `trr_oracle_${s.reversals.length + 1}`
        s.reversals.push({ id, transferId, amount })
        s.keys.set(key, { body: "", id, at: Date.now() })
        return { id, amount }
      },
      list: async (q: { transfer_group?: string }) => {
        if (q.transfer_group && s.listFailGroups.has(q.transfer_group)) throw stripeError("StripeAPIError", 500)
        return {
        data:
          s.listBlindAfter !== null && Date.now() >= s.listBlindAfter
            ? []
            : s.transfers
                .filter((t) => t.transferGroup === q.transfer_group)
                .map((t) => {
                  const rev = s.reversals.filter((r) => r.transferId === t.id).reduce((n, r) => n + r.amount, 0)
                  return { id: t.id, amount: t.amount, amount_reversed: rev, currency: t.currency ?? "eur", destination: t.destination, reversed: rev >= t.amount, metadata: { orderId: t.orderId, role: t.role } }
                }),
        has_more: false,
        }
      },
      create: async (params: Record<string, unknown>, opts: { idempotencyKey: string }) => {
        s.counters.create++
        const fault = pickFault(s)
        if (fault === "slow") s.counters.slow++
        await new Promise((r) => setTimeout(r, fault === "slow" ? 40 : 5))
        if (fault === "error_before") {
          s.counters.errorBefore++
          throw stripeError("StripeAPIError", 500)
        }
        const body = JSON.stringify(params)
        const seen = s.keys.get(opts.idempotencyKey)
        if (seen && Date.now() - seen.at < IDEMPOTENCY_WINDOW_MS) {
          if (seen.body !== body) {
            s.counters.idempotencyMismatch++
            throw stripeError("StripeIdempotencyError", 400)
          }
          s.counters.idempotentReplay++
          return { id: seen.id }
        }
        const meta = (params.metadata ?? {}) as Record<string, string>
        const id = `tr_oracle_${s.transfers.length + 1}`
        s.transfers.push({
          id,
          orderId: String(meta.orderId),
          role: String(meta.role).toUpperCase(),
          amount: Number(params.amount),
          destination: String(params.destination),
          transferGroup: (params.transfer_group as string | undefined) ?? null,
          createdAt: Date.now(),
        })
        s.keys.set(opts.idempotencyKey, { body, id, at: Date.now() })
        if (fault === "lost_response") {
          s.counters.lost++
          throw stripeError("StripeConnectionError")
        }
        return { id }
      },
    },
  }
}
