import { beforeEach, describe, expect, it, vi } from "vitest"

import { ACCOUNT_LOCK_PREFIX } from "@/lib/auth-account-lock"
import { oauthLockVerdict } from "@/lib/auth-account-lock.server"

/**
 * A locked account (R1, 2026-11-30) must not be reopened by the two paths that bypass the password check:
 * - the password reset (whoever reads the account's inbox could set a new password over the lock);
 * - a linked Google / Facebook account (a new session the 5-minute revalidation would only end afterwards).
 */
const LOCKED = `${ACCOUNT_LOCK_PREFIX}2026-11-30:$2a$10$abcdefghijklmnopqrstuv`
const OPEN = "$2a$10$abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQR"

const db = vi.hoisted(() => ({
  user: null as null | { id: string; email: string; name: string | null; role: string; password: string | null },
  token: null as null | { id: string; userId: string; expiresAt: Date },
  created: 0,
  deletedFor: [] as string[],
  writes: [] as { password: string }[],
}))

function matchesWhere(password: string | null, where: Record<string, unknown>): boolean {
  const or = where.OR as Array<Record<string, unknown>> | undefined
  if (!or) return true
  return or.some((c) => {
    if ("password" in c && c.password === null) return password === null
    const not = c.NOT as { password?: { startsWith?: string } } | undefined
    if (not?.password?.startsWith) return password !== null && !password.startsWith(not.password.startsWith)
    return false
  })
}

vi.mock("server-only", () => ({}))
vi.mock("@/lib/emails/send-order-confirmation", () => ({ resolveAppUrl: () => "https://affisell.test" }))
vi.mock("@/lib/emails/send-password-reset", () => ({ sendPasswordResetEmail: vi.fn(async () => ({ ok: true })) }))
vi.mock("@/lib/prisma", () => {
  const tx = {
    user: {
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: { password: string } }) => {
        const u = db.user
        if (!u || u.id !== where.id || !matchesWhere(u.password, where)) return { count: 0 }
        u.password = data.password
        db.writes.push(data)
        return { count: 1 }
      }),
    },
    passwordResetToken: {
      deleteMany: vi.fn(async ({ where }: { where: { userId: string } }) => {
        db.deletedFor.push(where.userId)
        if (db.token?.userId === where.userId) db.token = null
        return { count: 1 }
      }),
    },
  }
  return {
    prisma: {
      user: { findFirst: vi.fn(async () => (db.user ? { ...db.user } : null)) },
      passwordResetToken: {
        ...tx.passwordResetToken,
        create: vi.fn(async () => {
          db.created += 1
          return {}
        }),
        findUnique: vi.fn(async () => db.token),
        delete: vi.fn(async () => ({})),
      },
      $transaction: vi.fn(async (arg: unknown) =>
        typeof arg === "function" ? (arg as (t: typeof tx) => Promise<unknown>)(tx) : Promise.all(arg as unknown[])
      ),
    },
  }
})

const { requestPasswordReset, resetPasswordWithToken } = await import("@/lib/password-reset.server")
const { sendPasswordResetEmail } = await import("@/lib/emails/send-password-reset")

beforeEach(() => {
  db.user = { id: "u1", email: "gate-supplier@affisell.com", name: null, role: "SUPPLIER", password: OPEN }
  db.token = null
  db.created = 0
  db.deletedFor = []
  db.writes = []
  vi.mocked(sendPasswordResetEmail).mockClear()
})

describe("password reset never reopens a locked account", () => {
  it("an open account still gets its reset e-mail (unchanged behaviour)", async () => {
    await requestPasswordReset("gate-supplier@affisell.com")
    expect(db.created).toBe(1)
    expect(sendPasswordResetEmail).toHaveBeenCalledTimes(1)
  })

  it("a locked account gets no token and no e-mail, and its older tokens are deleted", async () => {
    db.user!.password = LOCKED
    await requestPasswordReset("gate-supplier@affisell.com")
    expect(db.created).toBe(0)
    expect(sendPasswordResetEmail).not.toHaveBeenCalled()
    expect(db.deletedFor).toEqual(["u1"])
  })

  it("a token issued BEFORE the lock cannot overwrite it", async () => {
    db.user!.password = LOCKED
    db.token = { id: "t1", userId: "u1", expiresAt: new Date(Date.now() + 60_000) }
    const r = await resetPasswordWithToken("a".repeat(64), "new-password-123")
    expect(r).toEqual({ ok: false, error: "invalid_token" })
    expect(db.user!.password).toBe(LOCKED)
    expect(db.writes).toHaveLength(0)
    expect(db.token).toBeNull()
  })

  it("an open account (or one with no password yet) can still reset", async () => {
    db.token = { id: "t1", userId: "u1", expiresAt: new Date(Date.now() + 60_000) }
    expect(await resetPasswordWithToken("a".repeat(64), "new-password-123")).toEqual({ ok: true })
    expect(db.user!.password).not.toBe(OPEN)

    db.user!.password = null
    db.token = { id: "t2", userId: "u1", expiresAt: new Date(Date.now() + 60_000) }
    expect(await resetPasswordWithToken("b".repeat(64), "new-password-456")).toEqual({ ok: true })
  })
})

describe("OAuth sign-in on a locked account", () => {
  const reader = (impl: () => Promise<number>) => ({ user: { count: vi.fn(impl) } }) as never

  it("allowed when not locked, refused when locked, refused when the lock cannot be read", async () => {
    expect(await oauthLockVerdict(reader(async () => 0), "u1")).toBe("allowed")
    expect(await oauthLockVerdict(reader(async () => 1), "u1")).toBe("locked")
    expect(await oauthLockVerdict(reader(async () => Promise.reject(new Error("db down"))), "u1")).toBe("unverified")
  })

  it("tests the prefix in the database, never reads the hash", async () => {
    const count = vi.fn(async () => 0)
    await oauthLockVerdict({ user: { count } } as never, "u1")
    expect(count).toHaveBeenCalledWith({ where: { id: "u1", password: { startsWith: ACCOUNT_LOCK_PREFIX } } })
  })

  it("lib/auth.ts refuses the OAuth sign-in on any verdict but allowed", async () => {
    const { readFileSync } = await import("node:fs")
    const src = readFileSync(new URL("../auth.ts", import.meta.url), "utf8")
    expect(src).toMatch(/const lock = await oauthLockVerdict\(prisma, userId\)\s*\n\s*if \(lock !== "allowed"\) \{/)
  })
})
