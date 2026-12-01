/**
 * Explainable self-diagnosis of the inbox / outbox (pure). From the health counters, says WHAT is wrong, the most
 * likely CAUSE, the IMPACT and the next ACTION — in words an operator can act on, with no personal data.
 * Feeds the ops alert and a future status page. Thresholds are deliberately simple and listed here.
 */
export type ReliabilityHealth = {
  inbox: { stuck?: number; failed?: number; inFlight?: number; oldestOpenSec?: number; maxAttemptsOpen?: number }
  outbox: { due?: number; stuckSending?: number; dead?: number; retrying?: number; oldestUnsentSec?: number }
}

export type Finding = {
  code: string
  severity: "critical" | "high" | "medium" | "info"
  what: string
  likelyCause: string
  impact: string
  action: string
}

export const THRESHOLDS = {
  outboxBacklogSec: 15 * 60,
  inboxOpenSec: 30 * 60,
  retryingWarn: 20,
  attemptsWarn: 5,
} as const

export function diagnoseReliability(h: ReliabilityHealth): Finding[] {
  const f: Finding[] = []
  const n = (v: number | undefined) => Number(v ?? 0)

  if (n(h.outbox.dead) > 0)
    f.push({
      code: "outbox_dead",
      severity: "high",
      what: `${n(h.outbox.dead)} side effect(s) gave up after all attempts`,
      likelyCause: "provider rejecting the message (bad address / template) or a long provider outage",
      impact: "customers or partners did not receive these messages",
      action: "read lastErrorCode per kind; fix the cause, then re-queue the rows (status back to pending)",
    })
  if (n(h.outbox.due) > 0 && n(h.outbox.oldestUnsentSec) > THRESHOLDS.outboxBacklogSec)
    f.push({
      code: n(h.outbox.retrying) > 0 ? "outbox_provider_failing" : "outbox_worker_not_running",
      severity: "medium",
      what: `${n(h.outbox.due)} message(s) due, oldest waiting ${Math.round(n(h.outbox.oldestUnsentSec) / 60)} min`,
      likelyCause:
        n(h.outbox.retrying) > 0
          ? "sends are failing and being retried (provider outage, quota)"
          : "nothing is draining the outbox (cron stopped, after() not running)",
      impact: "messages are late, not lost",
      action: n(h.outbox.retrying) > 0 ? "check the provider status and quotas" : "check the drain cron and its logs",
    })
  if (n(h.outbox.stuckSending) > 0)
    f.push({
      code: "outbox_worker_crashed",
      severity: "medium",
      what: `${n(h.outbox.stuckSending)} message(s) left 'sending' after the lease expired`,
      likelyCause: "a worker died (timeout, deploy) after claiming — possibly after the provider accepted",
      impact: "will be re-sent automatically: a DUPLICATE is possible if the provider has no idempotency",
      action: "nothing to do if it recovers; if it repeats, shorten the work per drain or raise the function timeout",
    })
  if (n(h.inbox.stuck) > 0)
    f.push({
      code: "inbox_worker_crashed",
      severity: "medium",
      what: `${n(h.inbox.stuck)} incoming event(s) taken but never finished`,
      likelyCause: "the handler crashed or timed out mid-processing",
      impact: "the provider's retry (or the recovery job) will reprocess them; nothing was applied twice",
      action: "if the provider's retry window may be over, run the recovery job for events that kept their payload",
    })
  if (n(h.inbox.failed) > 0)
    f.push({
      code: n(h.inbox.maxAttemptsOpen) >= THRESHOLDS.attemptsWarn ? "inbox_poison_event" : "inbox_events_failing",
      severity: n(h.inbox.maxAttemptsOpen) >= THRESHOLDS.attemptsWarn ? "high" : "medium",
      what: `${n(h.inbox.failed)} incoming event(s) failed (max ${n(h.inbox.maxAttemptsOpen)} attempts)`,
      likelyCause:
        n(h.inbox.maxAttemptsOpen) >= THRESHOLDS.attemptsWarn
          ? "an event that fails every time (bad data, missing record): retries will not fix it"
          : "a transient dependency failure (database, partner API)",
      impact: "the business effect of these events is NOT applied yet",
      action: "group by lastErrorCode; poison events need a code fix or a manual decision",
    })
  if (n(h.inbox.inFlight) > 0 && n(h.inbox.oldestOpenSec) > THRESHOLDS.inboxOpenSec && n(h.inbox.stuck) === 0 && n(h.inbox.failed) === 0)
    f.push({
      code: "inbox_slow",
      severity: "info",
      what: "events are being processed but the oldest open one is over 30 min old",
      likelyCause: "a provider is retrying an event whose lease keeps being renewed",
      impact: "delay only",
      action: "look at the oldest open event's provider",
    })
  return f.sort((a, b) => ["critical", "high", "medium", "info"].indexOf(a.severity) - ["critical", "high", "medium", "info"].indexOf(b.severity))
}
