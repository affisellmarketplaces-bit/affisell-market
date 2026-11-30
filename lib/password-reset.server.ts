import "server-only"

import { createHash, randomBytes } from "node:crypto"

import bcrypt from "bcryptjs"

import { resolveAppUrl } from "@/lib/emails/send-order-confirmation"
import type { PasswordResetPortal } from "@/emails/password-reset"
import { maskEmailForLog } from "@/lib/emails/mask-email"
import { sendPasswordResetEmail } from "@/lib/emails/send-password-reset"
import { ACCOUNT_LOCK_PREFIX, isPasswordLocked } from "@/lib/auth-account-lock"
import { isValidEmailIdentifier } from "@/lib/auth-login-portal"
import { prisma } from "@/lib/prisma"

const TOKEN_TTL_MS = 60 * 60 * 1000

function hashResetToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex")
}

function newResetToken(): string {
  return randomBytes(32).toString("hex")
}

/** Always resolves without leaking whether the email exists. */
export async function requestPasswordReset(emailRaw: string): Promise<void> {
  const email = emailRaw.trim().toLowerCase()
  if (!isValidEmailIdentifier(email)) return

  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, email: true, name: true, role: true, password: true },
  })
  if (!user) {
    console.log("[auth-forgot-password]", { email, result: "unknown_email" })
    return
  }
  // A neutralised account (lib/auth-account-lock.ts) must not be reopened by whoever reads its inbox: no token, no
  // e-mail, the same silent answer as an unknown address. Only `unlock` (scripts/account-access.ts) reopens it.
  if (isPasswordLocked(user.password)) {
    await prisma.passwordResetToken.deleteMany({ where: { userId: user.id } })
    console.log("[auth-forgot-password]", { userId: user.id, result: "account_locked" })
    return
  }

  const token = newResetToken()
  const tokenHash = hashResetToken(token)
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS)

  await prisma.$transaction([
    prisma.passwordResetToken.deleteMany({ where: { userId: user.id } }),
    prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash, expiresAt },
    }),
  ])

  const portal: PasswordResetPortal =
    user.role === "AFFILIATE"
      ? "affiliate"
      : user.role === "SUPPLIER"
        ? "supplier"
        : user.role === "AGENT"
          ? "agent"
          : null
  const portalParam = portal ? `&portal=${portal}` : ""
  const resetUrl = `${resolveAppUrl()}/auth/reset-password?token=${encodeURIComponent(token)}${portalParam}`
  const accountEmail = user.email.trim().toLowerCase()

  const sent = await sendPasswordResetEmail({
    accountEmail,
    name: user.name,
    resetUrl,
    portal,
  })

  console.log("[auth-forgot-password]", {
    userId: user.id,
    accountEmail: maskEmailForLog(accountEmail),
    result: sent.ok ? "email_sent" : "email_skipped",
    error: sent.ok ? undefined : sent.error,
  })
}

export async function resetPasswordWithToken(
  tokenRaw: string,
  passwordRaw: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const token = tokenRaw.trim()
  if (token.length < 16) {
    return { ok: false, error: "invalid_token" }
  }
  if (passwordRaw.length < 8) {
    return { ok: false, error: "password_too_short" }
  }

  const tokenHash = hashResetToken(token)
  const row = await prisma.passwordResetToken.findUnique({
    where: { tokenHash },
    select: { id: true, userId: true, expiresAt: true },
  })

  if (!row || row.expiresAt.getTime() < Date.now()) {
    if (row) {
      await prisma.passwordResetToken.delete({ where: { id: row.id } }).catch(() => {})
    }
    return { ok: false, error: "invalid_token" }
  }

  const hash = await bcrypt.hash(passwordRaw, 10)

  // Conditional write: a token issued BEFORE the account was locked must not overwrite the lock. The condition is
  // evaluated by the database in the same statement (no read-then-write race with `account-access lock`).
  const written = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.updateMany({
      where: {
        id: row.userId,
        OR: [{ password: null }, { NOT: { password: { startsWith: ACCOUNT_LOCK_PREFIX } } }],
      },
      data: { password: hash },
    })
    await tx.passwordResetToken.deleteMany({ where: { userId: row.userId } })
    return updated.count
  })

  if (written !== 1) {
    console.log("[auth-reset-password]", { userId: row.userId, result: "account_locked" })
    return { ok: false, error: "invalid_token" }
  }

  console.log("[auth-reset-password]", { userId: row.userId, result: "ok" })
  return { ok: true }
}
