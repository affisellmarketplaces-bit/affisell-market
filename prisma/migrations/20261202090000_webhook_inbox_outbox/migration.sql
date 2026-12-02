-- Durable inbox (incoming webhooks), resource versions (ordering) and outbox (side effects) — session B, 2026-12-02.
-- Three ISOLATED tables: no link to any business table, nothing reads them until a writer is wired.
-- Explicit, no conditional creation (a drift must fail loudly — see docs/DEPLOY-SCHEMA-CHANGES.md).
-- Design and guarantees: claude/architecture-webhook-inbox-outbox.md · SQL proofs: scripts/sql/test-inbox-outbox.ts

-- 1. Inbox: one row per (provider, eventKey). Operational deduplication, NOT an archive (see retention).
CREATE TABLE "WebhookInbox" (
    "id"            UUID         NOT NULL DEFAULT gen_random_uuid(),
    "provider"      TEXT         NOT NULL,
    "eventKey"      TEXT         NOT NULL,
    "status"        TEXT         NOT NULL DEFAULT 'processing',
    "attempts"      INTEGER      NOT NULL DEFAULT 1,
    -- Fencing: every claim gets a NEW token; only the holder of the current token can complete or fail the event.
    "leaseToken"    UUID         NOT NULL DEFAULT gen_random_uuid(),
    "leaseUntil"    TIMESTAMPTZ  NOT NULL,
    "resourceKey"   TEXT,
    "sourceVersion" TEXT,
    -- Kept only while the event is not done (recovery without the provider's retry); NULLed when done.
    "payload"       JSONB,
    "payloadSha256" TEXT,
    "outcome"       TEXT,
    "lastErrorCode" TEXT,
    "receivedAt"    TIMESTAMPTZ  NOT NULL DEFAULT now(),
    "lastAttemptAt" TIMESTAMPTZ  NOT NULL DEFAULT now(),
    "doneAt"        TIMESTAMPTZ,
    CONSTRAINT "WebhookInbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WebhookInbox_status_check" CHECK ("status" IN ('processing', 'done', 'failed')),
    CONSTRAINT "WebhookInbox_done_has_date" CHECK (("status" = 'done') = ("doneAt" IS NOT NULL)),
    CONSTRAINT "WebhookInbox_done_has_no_payload" CHECK ("status" <> 'done' OR "payload" IS NULL),
    CONSTRAINT "WebhookInbox_key_lengths" CHECK (length("provider") BETWEEN 1 AND 40 AND length("eventKey") BETWEEN 1 AND 300),
    CONSTRAINT "WebhookInbox_error_code_short" CHECK ("lastErrorCode" IS NULL OR length("lastErrorCode") <= 120)
);
CREATE UNIQUE INDEX "WebhookInbox_provider_eventKey_key" ON "WebhookInbox"("provider", "eventKey");
CREATE INDEX "WebhookInbox_status_leaseUntil_idx" ON "WebhookInbox"("status", "leaseUntil");
CREATE INDEX "WebhookInbox_doneAt_idx" ON "WebhookInbox"("doneAt");

-- 2. Last applied source version per (provider, resource): ordering for providers that send one.
CREATE TABLE "WebhookResourceVersion" (
    "provider"    TEXT        NOT NULL,
    "resourceKey" TEXT        NOT NULL,
    "versionKind" TEXT        NOT NULL,
    "version"     NUMERIC     NOT NULL,
    "updatedAt"   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT "WebhookResourceVersion_pkey" PRIMARY KEY ("provider", "resourceKey"),
    CONSTRAINT "WebhookResourceVersion_kind_check" CHECK ("versionKind" IN ('timestamp_ms', 'sequence', 'rank'))
);

-- 3. Outbox: side effects decided inside a business transaction, sent after the commit, at least once.
CREATE TABLE "Outbox" (
    "id"                UUID         NOT NULL DEFAULT gen_random_uuid(),
    "kind"              TEXT         NOT NULL,
    "dedupeKey"         TEXT         NOT NULL,
    -- Ids + the minimal context frozen at decision time (e.g. tracking number, template version). Personal data
    -- (address, e-mail) is RE-READ at send time, never copied here.
    "payload"           JSONB        NOT NULL,
    "templateVersion"   TEXT,
    -- Ordering: rows of one aggregate (e.g. `order:<id>`) are delivered in creation order — a row is not claimed while
    -- an EARLIER row of the same aggregate is still pending / sending. NULL = no ordering constraint.
    "aggregateKey"      TEXT,
    -- Staleness: past this instant the effect is pointless (a flash-deal alert…) → `expired`, never sent. NULL = never.
    "notAfter"          TIMESTAMPTZ,
    "status"            TEXT         NOT NULL DEFAULT 'pending',
    "attempts"          INTEGER      NOT NULL DEFAULT 0,
    "maxAttempts"       INTEGER      NOT NULL DEFAULT 8,
    "nextAttemptAt"     TIMESTAMPTZ  NOT NULL DEFAULT now(),
    "leaseToken"        UUID,
    "leaseUntil"        TIMESTAMPTZ,
    "providerMessageId" TEXT,
    "lastErrorCode"     TEXT,
    "createdAt"         TIMESTAMPTZ  NOT NULL DEFAULT now(),
    "sentAt"            TIMESTAMPTZ,
    "deadAt"            TIMESTAMPTZ,
    "expiredAt"         TIMESTAMPTZ,
    -- Dead-letter replay is a HUMAN decision, recorded on the row (who, when, how many times).
    "replayCount"       INTEGER      NOT NULL DEFAULT 0,
    "lastReplayAt"      TIMESTAMPTZ,
    "lastReplayBy"      TEXT,
    CONSTRAINT "Outbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Outbox_status_check" CHECK ("status" IN ('pending', 'sending', 'sent', 'dead', 'expired')),
    CONSTRAINT "Outbox_expired_has_date" CHECK (("status" = 'expired') = ("expiredAt" IS NOT NULL)),
    CONSTRAINT "Outbox_replay_bounded" CHECK ("replayCount" BETWEEN 0 AND 5 AND ("lastReplayBy" IS NULL OR length("lastReplayBy") BETWEEN 1 AND 80)),
    CONSTRAINT "Outbox_aggregate_key_length" CHECK ("aggregateKey" IS NULL OR length("aggregateKey") BETWEEN 1 AND 200),
    CONSTRAINT "Outbox_sending_has_lease" CHECK ("status" <> 'sending' OR ("leaseToken" IS NOT NULL AND "leaseUntil" IS NOT NULL)),
    CONSTRAINT "Outbox_sent_has_date" CHECK (("status" = 'sent') = ("sentAt" IS NOT NULL)),
    CONSTRAINT "Outbox_attempts_bounded" CHECK ("attempts" >= 0 AND "maxAttempts" BETWEEN 1 AND 50 AND "attempts" <= "maxAttempts"),
    CONSTRAINT "Outbox_error_code_short" CHECK ("lastErrorCode" IS NULL OR length("lastErrorCode") <= 120)
);
CREATE UNIQUE INDEX "Outbox_dedupeKey_key" ON "Outbox"("dedupeKey");
CREATE INDEX "Outbox_status_nextAttemptAt_idx" ON "Outbox"("status", "nextAttemptAt");
CREATE INDEX "Outbox_status_leaseUntil_idx" ON "Outbox"("status", "leaseUntil");
CREATE INDEX "Outbox_aggregateKey_createdAt_idx" ON "Outbox"("aggregateKey", "createdAt");
