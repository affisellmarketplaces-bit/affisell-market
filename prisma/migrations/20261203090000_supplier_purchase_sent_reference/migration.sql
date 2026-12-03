-- DIV-5 (session B, 02/12/2026): every reference SENT to a supplier, recorded BEFORE the external call, under the
-- purchase reservation. The reconciler searches the supplier with ALL of them (W7, ALR-E20): no path — batch engine,
-- AutoDS, blind dropship, AliExpress, partner REST — can send a reference that is later unsearchable.
-- Isolated table, no foreign key (claims are keyed by text), append-only from the application.
CREATE TABLE "SupplierPurchaseSentReference" (
    "id" BIGSERIAL NOT NULL,
    "claimId" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "sentAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT "SupplierPurchaseSentReference_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SupplierPurchaseSentReference_reference_length" CHECK (char_length("reference") BETWEEN 1 AND 300),
    CONSTRAINT "SupplierPurchaseSentReference_claim_length" CHECK (char_length("claimId") BETWEEN 1 AND 300)
);
CREATE UNIQUE INDEX "SupplierPurchaseSentReference_claimId_reference_key" ON "SupplierPurchaseSentReference" ("claimId", "reference");
