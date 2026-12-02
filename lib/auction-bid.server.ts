import "server-only"

import { minNextBidCents } from "@/lib/auction-math"
import { prisma } from "@/lib/prisma"

export type PlaceAuctionBidResult =
  | {
      ok: true
      amountCents: number
      bidCount: number
    }
  | { ok: false; error: string; code: "ENDED" | "LOW_BID" | "NOT_FOUND" | "RATE" }

const RATE_WINDOW_MS = 2_000
/** A bid that lost a race is re-checked against the fresh price this many times in total before giving up. */
const MAX_CAS_ATTEMPTS = 3

export async function placeAuctionBid(
  userId: string,
  auctionId: string,
  amountCents: number
): Promise<PlaceAuctionBidResult> {
  const id = auctionId.trim()
  if (!id) return { ok: false, error: "Missing auction", code: "NOT_FOUND" }

  const now = new Date()

  const auction = await prisma.auction.findUnique({
    where: { id },
    select: {
      id: true,
      status: true,
      endsAt: true,
      startPriceCents: true,
      currentBidCents: true,
      bidCount: true,
    },
  })

  if (!auction) return { ok: false, error: "Auction not found", code: "NOT_FOUND" }
  if (auction.status === "ENDED" || auction.status === "CANCELLED" || now >= auction.endsAt) {
    return { ok: false, error: "Auction ended", code: "ENDED" }
  }

  const minBid = minNextBidCents(auction.startPriceCents, auction.currentBidCents)
  if (!Number.isFinite(amountCents) || amountCents < minBid) {
    return {
      ok: false,
      error: `Minimum bid is ${minBid} cents`,
      code: "LOW_BID",
    }
  }

  const recent = await prisma.auctionBid.findFirst({
    where: { auctionId: id, userId },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  })
  if (recent && now.getTime() - recent.createdAt.getTime() < RATE_WINDOW_MS) {
    return { ok: false, error: "Please wait before bidding again", code: "RATE" }
  }

  // Compare-and-set on the price READ: two concurrent bids used to both pass the minimum check and the second write
  // overwrote the first, so a LOWER bid could replace a higher one and the next minimum was computed from the wrong
  // price (proof: scripts/sql/test-auction-bid-race.ts). The UPDATE now applies only if the price is still the one the
  // check used, the auction is still open (status AND endsAt checked in SQL) — the row lock serialises the writers.
  // A bid that lost the race is re-checked against the fresh price (a still-valid higher bid is accepted), at most
  // MAX_CAS_ATTEMPTS times; the bid row is written only once the price moved.
  let updated: { currentBidCents: number; bidCount: number } | null = null
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS && !updated; attempt++) {
    const outcome = await prisma.$transaction(async (tx) => {
      const fresh = await tx.auction.findUnique({
        where: { id },
        select: { status: true, endsAt: true, startPriceCents: true, currentBidCents: true },
      })
      if (!fresh || fresh.status === "ENDED" || fresh.status === "CANCELLED" || now >= fresh.endsAt) return "closed" as const
      if (amountCents < minNextBidCents(fresh.startPriceCents, fresh.currentBidCents)) return "low" as const
      const won = await tx.auction.updateMany({
        where: {
          id,
          currentBidCents: fresh.currentBidCents,
          status: { notIn: ["ENDED", "CANCELLED"] },
          endsAt: { gt: new Date() },
        },
        data: { currentBidCents: amountCents, bidCount: { increment: 1 } },
      })
      if (won.count !== 1) return "raced" as const
      await tx.auctionBid.create({ data: { auctionId: id, userId, amountCents } })
      return tx.auction.findUnique({ where: { id }, select: { currentBidCents: true, bidCount: true } })
    })
    if (outcome === "closed" || outcome === "low") break
    if (outcome !== "raced") updated = outcome
  }

  if (!updated) {
    return { ok: false, error: "Bid too low or auction closed", code: "LOW_BID" }
  }

  console.log("[auctions]", { auctionId: id, userId, amountCents, result: "bid" })
  return {
    ok: true,
    amountCents: updated.currentBidCents,
    bidCount: updated.bidCount,
  }
}
