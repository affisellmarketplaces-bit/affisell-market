/** The scheduled run only prints the HTTP status: findings must be alerted, and a failed replay must not answer 200. */
import { beforeEach, describe, expect, it, vi } from "vitest"

const { state, alert } = vi.hoisted(() => ({
  state: { result: { decisions: [] as Array<Record<string, unknown>>, replayed: [] as Array<{ disputeId: string; status: string; error: string | null }> } },
  alert: vi.fn(async (_text: string) => ({ slack: true, discord: false })),
}))

vi.mock("@/lib/cron/authorize-cron-request", () => ({ authorizeCronRequest: () => null }))
vi.mock("@/lib/finance/dispute-reconcile.server", () => ({ reconcileStripeDisputes: async () => state.result }))
vi.mock("@/lib/ops-webhook", () => ({ opsWebhookAlert: alert }))

import { GET } from "@/app/api/cron/reconcile-disputes/route"

const run = () => GET(new Request("http://localhost/api/cron/reconcile-disputes") as never)
const decision = { disputeId: "dp_1", action: "replay", reason: "missing_hold", expectedHold: "dispute_open" }

describe("reconcile-disputes cron", () => {
  beforeEach(() => {
    state.result = { decisions: [], replayed: [] }
    alert.mockClear()
  })

  it("nothing to do: 200 and no alert", async () => {
    expect((await run()).status).toBe(200)
    expect(alert).not.toHaveBeenCalled()
  })

  it("a finding is alerted even when nothing failed (report mode)", async () => {
    state.result = { decisions: [decision], replayed: [] }
    expect((await run()).status).toBe(200)
    expect(alert).toHaveBeenCalledTimes(1)
    expect(alert.mock.calls[0]![0]).toContain("dp_1")
  })

  it("a failed replay answers 500 so the strict job turns red", async () => {
    state.result = { decisions: [decision], replayed: [{ disputeId: "dp_1", status: "failed", error: "boom" }] }
    expect((await run()).status).toBe(500)
    expect(alert).toHaveBeenCalledTimes(1)
  })
})
