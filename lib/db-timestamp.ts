/**
 * A PostgreSQL `timestamp(3)` (without time zone) holds UTC in this schema (Prisma's convention). Prisma returns it as
 * a Date, but a raw driver (psql, a pg adapter configured for strings) returns text such as "2026-12-03 22:20:01.5"
 * with no zone — and `new Date(text)` then reads it in the PROCESS's local time zone. On a machine in UTC+1 a claim
 * touched 2 minutes ago looked 62 minutes old (found by re-running the reconciler harness outside UTC, 03/12/2026).
 *
 * Always read database timestamps through this: a Date is kept; a string without an explicit zone is read as UTC; a
 * string with "Z" or an offset is read as written; anything unparseable throws (never a silent "Invalid Date").
 */
export function dbTimestampToDate(v: Date | string): Date {
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new RangeError("dbTimestampToDate: invalid Date")
    return v
  }
  const s = v.trim()
  const hasZone = /(Z|[+-]\d{2}(:?\d{2})?)$/i.test(s)
  // PostgreSQL writes short offsets ("+01"); JavaScript needs "+01:00".
  const iso = s.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00")
  const d = new Date(hasZone ? iso : `${iso}Z`)
  if (Number.isNaN(d.getTime())) throw new RangeError(`dbTimestampToDate: unparseable timestamp`)
  return d
}
