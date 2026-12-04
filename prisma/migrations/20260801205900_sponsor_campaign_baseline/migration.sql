-- MIG-01 — "SponsorCampaign" was never created by a migration (the table reached
-- the databases outside the migration history), so the history could not be
-- replayed on an empty database: 20260801210000_sponsor_success_fee failed with
-- `relation "SponsorCampaign" does not exist`.
--
-- This migration creates the table in the shape of prisma/schema.prisma.
--
-- * Empty database (new branch, disaster recovery, CI): the table is created and
--   the rest of the history replays.
-- * Database that already has the table (production, staging): CREATE is skipped,
--   and so that IF NOT EXISTS cannot HIDE a drift, the block at the end FAILS the
--   migration if any expected column is missing or has another type. Missing
--   indexes / foreign keys are added (they are what the schema declares).
--
-- Timestamp chosen just before 20260801210000 so that a replay from empty runs it
-- first. `prisma migrate deploy` applies a pending migration whatever its date.

CREATE TABLE IF NOT EXISTS "SponsorCampaign" (
  "id" TEXT NOT NULL,
  "payerUserId" TEXT NOT NULL,
  "payerRole" TEXT NOT NULL,
  "productId" TEXT NOT NULL,
  "affiliateProductId" TEXT,
  "sponsorRateBps" INTEGER NOT NULL,
  "htCentsSnapshot" INTEGER NOT NULL,
  "feeCents" INTEGER NOT NULL,
  "billingMode" TEXT NOT NULL DEFAULT 'SUCCESS_FEE',
  "accruedFeeCents" INTEGER NOT NULL DEFAULT 0,
  "durationDays" INTEGER NOT NULL,
  "placement" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
  "boostScore" INTEGER NOT NULL DEFAULT 0,
  "setsListingFeatured" BOOLEAN NOT NULL DEFAULT false,
  "startsAt" TIMESTAMP(3),
  "endsAt" TIMESTAMP(3),
  "stripeCheckoutSessionId" TEXT,
  "stripePaymentIntentId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "SponsorCampaign_pkey" PRIMARY KEY ("id")
);

-- A pre-existing table must have exactly the columns the application reads.
DO $$
DECLARE
  expected TEXT[][] := ARRAY[
    ['id','text'], ['payerUserId','text'], ['payerRole','text'], ['productId','text'],
    ['affiliateProductId','text'], ['sponsorRateBps','integer'], ['htCentsSnapshot','integer'],
    ['feeCents','integer'], ['durationDays','integer'], ['placement','text'], ['status','text'],
    ['boostScore','integer'], ['setsListingFeatured','boolean'],
    ['startsAt','timestamp without time zone'], ['endsAt','timestamp without time zone'],
    ['stripeCheckoutSessionId','text'], ['stripePaymentIntentId','text'],
    ['createdAt','timestamp without time zone'], ['updatedAt','timestamp without time zone']
  ];
  i INT;
  found TEXT;
BEGIN
  -- billingMode / accruedFeeCents are left to 20260801210000 (ADD COLUMN IF NOT EXISTS).
  FOR i IN 1 .. array_length(expected, 1) LOOP
    SELECT data_type INTO found
      FROM information_schema.columns
     WHERE table_schema = current_schema()
       AND table_name = 'SponsorCampaign'
       AND column_name = expected[i][1];
    IF found IS NULL THEN
      RAISE EXCEPTION 'MIG-01: "SponsorCampaign"."%" is missing — schema drift, fix it by hand before deploying', expected[i][1];
    ELSIF found <> expected[i][2] THEN
      RAISE EXCEPTION 'MIG-01: "SponsorCampaign"."%" is % (expected %) — schema drift', expected[i][1], found, expected[i][2];
    END IF;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "SponsorCampaign_stripeCheckoutSessionId_key"
  ON "SponsorCampaign"("stripeCheckoutSessionId");
CREATE UNIQUE INDEX IF NOT EXISTS "SponsorCampaign_stripePaymentIntentId_key"
  ON "SponsorCampaign"("stripePaymentIntentId");
CREATE INDEX IF NOT EXISTS "SponsorCampaign_status_endsAt_idx"
  ON "SponsorCampaign"("status", "endsAt");
CREATE INDEX IF NOT EXISTS "SponsorCampaign_affiliateProductId_status_idx"
  ON "SponsorCampaign"("affiliateProductId", "status");
CREATE INDEX IF NOT EXISTS "SponsorCampaign_productId_status_payerRole_idx"
  ON "SponsorCampaign"("productId", "status", "payerRole");
CREATE INDEX IF NOT EXISTS "SponsorCampaign_billingMode_status_idx"
  ON "SponsorCampaign"("billingMode", "status");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SponsorCampaign_payerUserId_fkey') THEN
    ALTER TABLE "SponsorCampaign" ADD CONSTRAINT "SponsorCampaign_payerUserId_fkey"
      FOREIGN KEY ("payerUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SponsorCampaign_productId_fkey') THEN
    ALTER TABLE "SponsorCampaign" ADD CONSTRAINT "SponsorCampaign_productId_fkey"
      FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'SponsorCampaign_affiliateProductId_fkey') THEN
    ALTER TABLE "SponsorCampaign" ADD CONSTRAINT "SponsorCampaign_affiliateProductId_fkey"
      FOREIGN KEY ("affiliateProductId") REFERENCES "AffiliateProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
