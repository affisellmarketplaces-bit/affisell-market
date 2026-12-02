import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
const db = vi.hoisted(() => ({
  auction: { status: "LIVE", endsAt: new Date(Date.now() + 3_600_000), startPriceCents: 1000, currentBidCents: 1000, bidCount: 0 },
  bids: [] as Array<{ userId: string; amountCents: number }>,
  /** prices written by "someone else" right before our next compare-and-set */
  interleave: [] as number[],
}))
vi.mock("@/lib/prisma", () => {
  const auction = {
    findUnique: vi.fn(async () => ({ ...db.auction })),
    updateMany: vi.fn(async ({ where, data }: { where: { currentBidCents: number }; data: { currentBidCents: number } }) => {
      const other = db.interleave.shift()
      if (other !== undefined) {
        db.auction.currentBidCents = other
        db.auction.bidCount += 1
        db.bids.push({ userId: "other", amountCents: other })
      }
      if (db.auction.currentBidCents !== where.currentBidCents) return { count: 0 }
      db.auction.currentBidCents = data.currentBidCents
      db.auction.bidCount += 1
      return { count: 1 }
    }),
  }
  const auctionBid = {
    findFirst: vi.fn(async () => null),
    create: vi.fn(async ({ data }: { data: { userId: string; amountCents: number } }) => db.bids.push(data)),
  }
  const prisma = { auction, auctionBid, $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma) }
  return { prisma }
})

import { placeAuctionBid } from "@/lib/auction-bid.server"

beforeEach(() => {
  db.auction = { status: "LIVE", endsAt: new Date(Date.now() + 3_600_000), startPriceCents: 1000, currentBidCents: 1000, bidCount: 0 }
  db.bids = []
  db.interleave = []
  vi.spyOn(console, "log").mockImplementation(() => {})
})

describe("auction bid — compare-and-set on the price read", () => {
  it("no race: accepted, price and count move once, one bid row", async () => {
    expect(await placeAuctionBid("u", "a", 1200)).toEqual({ ok: true, amountCents: 1200, bidCount: 1 })
    expect(db.bids).toEqual([{ auctionId: "a", userId: "u", amountCents: 1200 }])
  })
  it("a concurrent HIGHER bid lands first → ours (now too low) is refused, the higher price is never overwritten", async () => {
    db.interleave = [1500]
    expect(await placeAuctionBid("u", "a", 1200)).toMatchObject({ ok: false, code: "LOW_BID" })
    expect(db.auction.currentBidCents).toBe(1500)
    expect(db.bids.map((b) => b.userId)).toEqual(["other"])
  })
  it("a concurrent LOWER-but-valid bid lands first → ours is re-checked on the fresh price and accepted", async () => {
    db.interleave = [1100]
    expect(await placeAuctionBid("u", "a", 1300)).toEqual({ ok: true, amountCents: 1300, bidCount: 2 })
    expect(db.auction.currentBidCents).toBe(1300)
  })
  it("loses the race 3 times in a row → refused, nothing written for us (bounded retries)", async () => {
    db.interleave = [1100, 1210, 1330]
    expect(await placeAuctionBid("u", "a", 5000)).toMatchObject({ ok: false, code: "LOW_BID" })
    expect(db.bids.every((b) => b.userId === "other")).toBe(true)
  })
  it("auction cancelled → refused before any write", async () => {
    db.auction.status = "CANCELLED"
    expect(await placeAuctionBid("u", "a", 1200)).toMatchObject({ ok: false })
    expect(db.bids).toEqual([])
  })
})
