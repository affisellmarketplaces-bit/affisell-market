import type { NextRequest } from "next/server"

import { handleDbWarm } from "@/lib/db-warm-route"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** Manual database wake-up. See lib/db-warm-route.ts (CRON_SECRET, SELECT 1 only, bounded). */
export function GET(req: NextRequest) {
  return handleDbWarm(req)
}
