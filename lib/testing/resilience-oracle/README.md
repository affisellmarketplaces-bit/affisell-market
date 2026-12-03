# Affisell resilience oracle (tests only — never imported by application code)

Runs the REAL money code of Affisell against a throwaway PostgreSQL, with every external party faked by a
deterministic, fault-injecting double, and judges the outcome with invariants that do not trust the code under test.

Layers (each reusable by every domain):
- `fake-stripe.ts` — Stripe double with the behaviours the code relies on (idempotency window that EXPIRES, list by
  transfer_group, lost responses, API errors, slow calls, refunds per charge). Seeded: a failing run replays.
- `invariants.ts` — judges from what the outside world would show (transfers at Stripe) against the ledger rows:
  `double_transfer`, `overpaid_leg`, `wrong_destination`, `success_without_transfer`, `paid_not_recorded`,
  `paid_on_ineligible_leg`, `paid_after_close`, `eligible_left_unpaid`. Each result is `{ id, count, examples }`.
- `report.ts` — `affisell.resilience-oracle/v1` JSON (scenario, seed, SHA, invariants, counters) for E's ledger and
  F's cockpit, written when `ORACLE_REPORT_DIR` is set.
- `lib/__tests__/helpers/oracle-prisma-adapter.ts` — the REAL generated client without the native engine (WASM query compiler + pg adapter), for
  sandboxes; CI uses the normal client.

Domains: payouts (process-transfers) — done. Next, same interfaces: refunds (A), agent withdrawals (#79), supplier
purchases (L5: claims, C7, pre-call), reconciliation (#80), disputes (D7).

Rule: the oracle never encodes a business rule of its own. When a scenario needs one (eligibility, payable amount),
it asks the production function (e.g. `evaluateTransferReleaseForRole`) — the owner of the rule stays its session.
