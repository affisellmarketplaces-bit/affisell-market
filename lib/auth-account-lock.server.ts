import type { PrismaClient } from "@prisma/client"

import { ACCOUNT_LOCK_PREFIX } from "@/lib/auth-account-lock"

type LockReader = Pick<PrismaClient, "user">

export type OauthLockVerdict = "allowed" | "locked" | "unverified"

/**
 * Whether an OAuth sign-in (Google / Facebook) may proceed for an existing account. A neutralised account (password
 * lock prefix, lib/auth-account-lock.ts) must not come back through a linked provider; if the lock cannot be read the
 * sign-in is refused (fail closed — the sign-in needs the database anyway). The SQL prefix test runs in the database:
 * the hash is never read into the application.
 */
export async function oauthLockVerdict(db: LockReader, userId: string): Promise<OauthLockVerdict> {
  try {
    const n = await db.user.count({ where: { id: userId, password: { startsWith: ACCOUNT_LOCK_PREFIX } } })
    return n === 0 ? "allowed" : "locked"
  } catch (err) {
    console.error("[auth signIn]", {
      result: "lock_lookup_failed",
      message: err instanceof Error ? err.message : String(err),
    })
    return "unverified"
  }
}
