/**
 * Self-test of the common race bench (scripts/sql/lib/race-bench.ts) — proves the bench SEES a lost update when the
 * code has one, and does not report one when the write is atomic. Real PostgreSQL, local throwaway database.
 *
 *   PGHOST=/tmp PGPORT=55432 PGUSER=postgres npx tsx --tsconfig tsconfig.json scripts/sql/test-race-bench.ts
 */
import { checks, forcedRace, withThrowawayDb } from "./lib/race-bench"
import type { PsqlSession } from "./lib/psql-session"

const { check, done } = checks()
const readBal = async (s: PsqlSession, id: string) =>
  (await s.$queryRawUnsafe<Array<{ b: number }>>(`SELECT "balance" AS b FROM "Acct" WHERE "id" = $1`, id))[0]!.b

async function main() {
  await withThrowawayDb("racebench", async ({ name, q }) => {
    q(`CREATE TABLE "Acct" ("id" text PRIMARY KEY, "balance" int NOT NULL)`)
    q(`INSERT INTO "Acct" VALUES ('naive', 100), ('atomic', 100), ('cas', 100)`)

    // naive read-then-absolute-write: two −60 on 100 both "succeed" → lost update (100 − 60 written twice = 40)
    const naive = (id: string) => ({
      read: (s: PsqlSession) => readBal(s, id),
      write: async (s: PsqlSession, b: number) => (b >= 60 ? s.$executeRawUnsafe(`UPDATE "Acct" SET "balance" = $2 WHERE "id" = $1`, id, b - 60) : 0),
    })
    const r1 = await forcedRace(name, naive("naive"), naive("naive"))
    check("bench forces the interleaving (B observed waiting on A's row lock)", r1.bWaited)
    check("CONTROL: naive code → both debits applied, final balance 40 instead of a refusal (the bench SEES the bug)", r1.aOut === 1 && r1.bOut === 1 && q(`SELECT "balance" FROM "Acct" WHERE "id"='naive'`) === "40")

    // atomic conditional decrement: the second is refused after the wait
    const atomic = (id: string) => ({
      read: async () => null,
      write: (s: PsqlSession) => s.$executeRawUnsafe(`UPDATE "Acct" SET "balance" = "balance" - 60 WHERE "id" = $1 AND "balance" >= 60`, id),
    })
    const r2 = await forcedRace(name, atomic("atomic"), atomic("atomic"))
    check("atomic decrement → second refused after waiting; balance 40, never negative, one debit", r2.bWaited && r2.aOut === 1 && r2.bOut === 0 && q(`SELECT "balance" FROM "Acct" WHERE "id"='atomic'`) === "40")

    // compare-and-set on the value read (auction shape)
    const cas = (id: string, to: number) => ({
      read: (s: PsqlSession) => readBal(s, id),
      write: (s: PsqlSession, b: number) => s.$executeRawUnsafe(`UPDATE "Acct" SET "balance" = $3 WHERE "id" = $1 AND "balance" = $2`, id, b, to),
    })
    const r3 = await forcedRace(name, cas("cas", 150), cas("cas", 120))
    check("compare-and-set → the stale writer changes nothing (150 kept, not overwritten by 120)", r3.aOut === 1 && r3.bOut === 0 && q(`SELECT "balance" FROM "Acct" WHERE "id"='cas'`) === "150")
  })
  done()
}
main().catch((e) => {
  console.error(e)
  process.exit(3)
})
