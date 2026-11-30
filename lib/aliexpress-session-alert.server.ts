import "server-only"

import { prisma } from "@/lib/prisma"

export const ALIEXPRESS_SESSION_NOTIF = "ALIEXPRESS_SESSION" as const
const DAY_MS = 24 * 60 * 60 * 1000

type AlertKind = "refresh_failed" | "not_persisted" | "expiring" | "reconnect_required"

/** How long one alert of a kind silences the next. A dead session (reconnect_required) does not change by itself: weekly. */
export const ALERT_DEDUPE_MS: Record<AlertKind, number> = {
  refresh_failed: DAY_MS,
  not_persisted: DAY_MS,
  expiring: DAY_MS,
  reconnect_required: 7 * DAY_MS,
}

const MESSAGES: Record<AlertKind, string> = {
  refresh_failed:
    "AliExpress · le renouvellement automatique de la session DropForge a échoué. Reconnectez AliExpress : /api/aliexpress/oauth/start",
  not_persisted:
    "AliExpress · la session a été renouvelée mais n’a pas pu être enregistrée en base. Reconnectez AliExpress : /api/aliexpress/oauth/start",
  expiring:
    "AliExpress · la session DropForge arrive à expiration. Reconnectez AliExpress avant qu’elle ne coupe les imports : /api/aliexpress/oauth/start",
  reconnect_required:
    "AliExpress · la session DropForge a expiré ou a été révoquée : le renouvellement automatique ne peut plus la rétablir. Il reprendra seul après reconnexion : /api/aliexpress/oauth/start",
}

/** In-app alert to every admin (once per `ALERT_DEDUPE_MS[kind]`) — so a dying session is fixed BEFORE imports break. */
export async function alertAdminsAliExpressSession(kind: AlertKind, detail?: string): Promise<void> {
  try {
    const admins = await prisma.user.findMany({ where: { role: "ADMIN" }, select: { id: true } })
    if (admins.length === 0) return
    const since = new Date(Date.now() - ALERT_DEDUPE_MS[kind])
    const message = detail ? `${MESSAGES[kind]} (${detail.slice(0, 120)})` : MESSAGES[kind]
    for (const a of admins) {
      const recent = await prisma.notification.findFirst({
        where: {
          userId: a.id,
          type: ALIEXPRESS_SESSION_NOTIF,
          createdAt: { gte: since },
          message: { startsWith: MESSAGES[kind] },
        },
        select: { id: true },
      })
      if (recent) continue
      await prisma.notification.create({
        data: { userId: a.id, type: ALIEXPRESS_SESSION_NOTIF, message },
      })
    }
  } catch (error) {
    console.error("[aliexpress-session-alert]", error instanceof Error ? error.message : String(error))
  }
}
