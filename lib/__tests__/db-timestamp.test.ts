import { afterEach, describe, expect, it } from "vitest"

import { dbTimestampToDate } from "@/lib/db-timestamp"

const savedTz = process.env.TZ

describe("dbTimestampToDate — database timestamps never depend on the process time zone", () => {
  afterEach(() => {
    process.env.TZ = savedTz
  })

  it.each(["UTC", "Europe/Paris", "America/New_York", "Asia/Tokyo"])("a zone-less timestamp is UTC whatever TZ=%s", (tz) => {
    process.env.TZ = tz
    expect(dbTimestampToDate("2026-12-03 22:20:01.5").toISOString()).toBe("2026-12-03T22:20:01.500Z")
    expect(dbTimestampToDate("2026-12-03T22:20:01").toISOString()).toBe("2026-12-03T22:20:01.000Z")
  })

  it("an explicit zone or offset is honoured; a Date is kept", () => {
    expect(dbTimestampToDate("2026-12-03 22:20:01+01").toISOString()).toBe("2026-12-03T21:20:01.000Z")
    expect(dbTimestampToDate("2026-12-03T22:20:01.000Z").toISOString()).toBe("2026-12-03T22:20:01.000Z")
    const d = new Date("2026-12-03T22:20:01Z")
    expect(dbTimestampToDate(d)).toBe(d)
  })

  it("garbage throws instead of becoming Invalid Date (an age computed from NaN would never be 'too recent')", () => {
    expect(() => dbTimestampToDate("yesterday")).toThrow(RangeError)
    expect(() => dbTimestampToDate(new Date("nope"))).toThrow(RangeError)
  })
})
