# Supplier purchases — inventory, lock, consequences, procedures

State: branch `local/supplier-purchase-gate` (PR #35). **Developed and tested, not merged, not deployed.** Nothing here is
active in production; production still runs `c593b698c`.

## 1. "Eleven paths" reconciled

The 28/11 report's table had **10 rows because it listed defects, not paths**. The paths are the **11 entry points**
below. They all end in **6 choke points** (the only functions that contact a supplier or move money to one). The
lock sits in the choke points, so an entry point cannot bypass it.

### Entry points (who starts a purchase)

| # | Entry point | File · function | Trigger | Ends in choke point |
|---|---|---|---|---|
| A | Webhook auto-buy | `lib/fulfillment/auto-buy.ts` · `triggerAutoBuyForPaymentIntent` → `processAutoBuyFulfillmentLog` | `payment_intent.succeeded` | ①, then ② as fallback, card ⑥ |
| B | Auto-buy BullMQ worker | `lib/fulfillment/bullmq/auto-buy.queue.ts` → `processAutoBuyFulfillmentLog` | queue | ①, ②, ⑥ |
| C | Checkout → batch engine | `lib/auto-order/enqueue.ts` → `lib/auto-order/engine.ts` · `runAutoFulfillmentBatch` | checkout fulfilment | ⑤ then ①/③/④ (adapter) |
| D | Admin retry | `lib/admin/auto-fulfill/retry-auto-buy.ts` | admin | as A |
| E | Manual / cron fulfil | `app/api/orders/[id]/fulfill/route.ts` → `fulfillAffisellOrderWithAliExpress` | admin or `CRON_SECRET` | ① |
| F | Ops create-order | `app/api/aliexpress/order/create/route.ts` | `CRON_SECRET` | ① (needs `orderId` or `idempotencyKey`) |
| G | Blind dropship | `inngest/functions/fulfill-blind-dropship-order.ts` → `lib/blind-dropship-fulfill.ts` | `payment_intent.succeeded` (blind) | ④ + the supplier's Stripe Connect payment, made BEFORE the order: policy `supplier_payment` AND `partner_rest` (closed → `awaiting_manual_payment`, nothing sent) and idempotency key `blind_supplier_pay_<order>_<supplier>` (a retry / concurrent run pays once) |
| H | Engine → CJ adapter | `lib/suppliers/adapters/cj-dropshipping.adapter.ts` · `placeOrder` (creates **and pays**) | engine, inline or worker | ③ |
| I | Engine → AliExpress / blind-REST adapters | `aliexpress.adapter.ts`, `blind-rest.adapter.ts` | engine, inline or worker | ①, ④ |
| J | China buying agents | `lib/china-buying/route-china-buy.ts` → `adapters/superbuy.ts`, `anovabuy.ts` | after payment, supplier import, `/api/supplier/china-buy` | ⑦ |
| K | Engine supplier payment | `lib/auto-order/payment/index.ts` · `executeSupplierPayment` | engine, before placement | ⑤ |

### Choke points (where the lock is)

| | Choke point | Channel | Reservation (claim key) | Double-order protection | Timeout / no answer | Tests |
|---|---|---|---|---|---|---|
| ① | `createAliExpressDsOrder` (`lib/aliexpress-ds-create-order.ts`) | `aliexpress` | `order:<Order.id>` (shared by A–F, I) | one claim per order across every path; `placed` replays the stored id | stops at the first call that may have reached AliExpress → `uncertain`; only "method not available" moves on | gate test: 1 call after timeout, replay across paths, refusal = 1 call |
| ② | `runAliExpressBrowserCheckout` (`lib/fulfillment/ae-browser-checkout.ts`) | `aliexpress` | same keys as ① | never runs after an uncertain or guard answer from ① | no real pay step exists (it answers `USE_DOCKER_WORKER`); a future one must use the guard (inventory test) | gate test + source pin |
| ③ | CJ `placeOrder` | `cj` | `order:<id>` per line; **continues the engine's claim** (token) | claim; the token cannot be forged | 4xx = refused · timeout / 5xx / no id = `uncertain`; an unpaid created order = `placed` (no second order) | gate test + engine test |
| ④ | `RestSupplierAdapter.createOrder` (`lib/suppliers/rest-adapter.ts`) | `partner_rest` | `blind:<order>:<supplier>` or the engine's `order:<id>` + token | claim; an Inngest retry gets the stored id back | 4xx = refused · no answer / 5xx / no id = `uncertain` | gate test (Inngest retry), blind payload tests |
| ⑤ | `executeSupplierPayment` (wallet / Stripe Connect) | `supplier_payment` | **the engine's claim** (no claim = refused) | wallet: debit + `paidCents` stamp in one transaction, only if not paid yet; Stripe: idempotency key `supplier_pay_<claim token>` + transfer id stamped | Stripe error = "money may have moved" → `uncertain` | engine test, PostgreSQL concurrency suites |
| ⑥ | `createAutoBuyVirtualCard` (Stripe Issuing) | `aliexpress` (policy) | — (creates spending power, not an order) | policy only | — | gate test |
| ⑦ | `chinaAgentPurchase` (`lib/china-buying/adapters/agent-purchase.ts`) | `china_agent` | `order:<id>` when the route has an order, else `china:<idempotencyKey>` | claim (the agent's own `ChinaBuyRouteLog` key is checked before the call and written after it, so it cannot stop concurrent calls — the claim does) | 4xx = refused · timeout / 5xx / answer without reference = `uncertain` (the invented `superbuy_<timestamp>` reference is gone) | engine test: 2 concurrent routes = 1 HTTP call |

Outside the lock on purpose: `AFFISELL_NATIVE` (the supplier fulfils its own order), `MANUAL` (an e-mail), and the stub
channels (TEMU, BIGBUY, ZENDROP, AMAZON, TIKTOK_SHOP: log only). None of them places a paid external order. If the
engine also **pays** them (wallet / Connect), the payment is locked (⑤, channel `supplier_payment`).

**Automated barrier**: `lib/__tests__/supplier-purchase-inventory.test.ts` scans `lib/ app/ workers/ inngest/ scripts/`
for the network markers of a purchase or of a supplier payment: AliExpress place-order methods, CJ create / pay, the
partner REST create path, China agent endpoints, `issuing.cards.create`, the wallet debit, the supplier transfer.
**Any file with a marker must call the policy or the guard, or the test fails.** It also checks that the AliExpress
place-order methods are called from a single module.

## 2. The lock

- **Policy** (`lib/supplier-purchase/policy.ts`): a purchase needs `SUPPLIER_PURCHASES_ENABLED=true` (exact) **and** its
  channel in `SUPPLIER_PURCHASE_CHANNELS` (`aliexpress`, `cj`, `partner_rest`, `china_agent`, `supplier_payment`).
  `DISABLE_AUTO_BUY` (other than absent / `false`) or `AUTO_ORDER_ENABLED` (other than absent / `true`) stops
  everything. Absent, misspelt, ambiguous or unknown → refused.
- **Daily quota (canary by construction)**: an open channel also needs an entry in `SUPPLIER_PURCHASE_DAILY_LIMITS`
  — `channel=N` (N = purchases STARTED in the last 24 h, 0–10000; a supplier refusal does not count) or
  `channel=unlimited`, comma-separated. No entry = refused (`daily_limit_absent`). The count and the claim happen in
  ONE transaction under a per-channel lock (`pg_advisory_xact_lock`, released at commit), so concurrent purchases can
  never overshoot it — proven on PostgreSQL with a control run that overshoots without the lock
  (`scripts/sql/test-supplier-purchase-claim.ts`, 7b). Quota used up → `daily_limit_reached`: nothing sent, the
  engine flags the order `MANUAL_REQUIRED`, and checkout refuses new lines depending on that channel. A replay of an
  order already placed still gets its stored id. `channel=0` = listed but paused.
- **Claim** (`lib/supplier-purchase/guard.server.ts`, table `SupplierPurchaseClaim`): one row per **order**, holding a
  random token.
  - Allowed transitions: `claimed` → `placed` | `rejected` | `uncertain`.
  - Only an **unpaid** `rejected` claim can be claimed again; the database itself refuses "paid and rejected".
  - The batch engine **holds one claim across payment and placement**: inline or in the BullMQ worker, the adapter
    continues it with the token.
  - A crash between payment and placement leaves "claimed, paid". That claim is refused automatically and appears in
    the reconciliation report.

## 3. Commercial consequences of deploying #35

- **Blocked immediately, all at once**, because neither new variable exists in production:
  - the 7 choke points above, i.e. auto-buy, the engine with AliExpress / CJ / blind REST, blind dropship, China agents
    and supplier payments;
  - the two ops routes (E, F).
  - Not blocked: native suppliers, who ship their own orders, and manual providers.
- **What is NOT blocked**: checkout. A buyer **can still pay** for a product that only ships if Affisell buys it.
  Nothing changes on the customer side, so these orders stay `paid` with no supplier order.
- **Orders already accepted**:
  - paid orders whose purchase has not started stay as they are: no purchase, no error;
  - queued work (`FulfillmentLog` PENDING/BUYING, `AutoFulfillmentBatch` PENDING/PROCESSING, blind orders `paid`)
    finds the lock closed and stops without buying;
  - nothing already bought is cancelled or refunded.
- **Measure before deploying** (read-only, server-enforced):
  `DATABASE_URL='<prod url>' npm run report:supplier-purchase-impact`. It reports live products that depend on an
  automatic purchase, by channel; paid orders from the last 60 days still waiting (count, amount, oldest); and queued
  work. It counted 0 locally; **production has not been measured** (no access from here).
- **So that no customer pays for an order that cannot ship — decision for the owner**:
  1. *Recommended*: while a channel is closed, take its dependent products out of checkout (unpurchasable, or marked
     "temporarily unavailable"). This needs a checkout change, which is not built yet.
  2. Keep selling and fulfil by hand (supplier dashboard), within the delivery promise.
  3. Refund automatically after N days without a supplier order. This is a money path and needs separate
     authorisation.
  Before any of these, run the impact report: if it shows 0 dependent live products, the question disappears.
- **Re-enabling a channel, explicitly and under control** (owner, once, per channel):
  1. migration applied (§4);
  2. `npm run report:supplier-purchase-claims` → nothing open;
  3. set `SUPPLIER_PURCHASES_ENABLED=true`, `SUPPLIER_PURCHASE_CHANNELS=<one channel>` (e.g. `cj`), plus
     `supplier_payment` if the engine pays that supplier, and a SMALL quota for each, e.g.
     `SUPPLIER_PURCHASE_DAILY_LIMITS=cj=3,supplier_payment=3` — raise it only after the first orders reconcile;
  4. redeploy, so the variables are certainly loaded;
  5. watch `[supplier-purchase]` logs for the first orders, then re-run the claims report;
  6. to close again, remove the channel from the list (or `SUPPLIER_PURCHASES_ENABLED`): effective at the next request.

## 4. Migration `20261127120000_supplier_purchase_claim`

**Proven on an isolated database** (`scripts/sql/test-supplier-purchase-claim-migration.sh`, local copy at the previous
schema version, 141 tables; 16/16 checks):
- no row lost or changed;
- outside the new table, the schema is byte-identical, so the previous code version is unaffected;
- 6 constraints present, primary key = one claim per key;
- a second application fails loudly;
- rollback (`DROP TABLE`) restores the identical schema with every other row intact.

**Table missing** (code deployed without the migration): every purchase is refused, with nothing paid and nothing sent
(proven on PostgreSQL in `test-supplier-purchase-engine-race.ts`). The Vercel build also stops before that: its
`schema verify` step fails on a pending migration (exit 5).

**Safe state**: keep the table. Dropping it forgets which orders were bought. To stop purchases, close the policy
instead (§3). The previous code never reads the table, so reverting the code is safe with the table in place.

**Order** (owner): staging `schema:migrate -- --expect-endpoint <staging ep>`, then `schema:verify`, then production
the same way, **before** deploying #35. Not applied anywhere except local throwaway databases.

**Repository history (found while testing)**: the repo's migration history cannot be replayed on an empty database —
`20260801210000_sponsor_success_fee` alters `SponsorCampaign` before any migration creates it. This was already the case
before #35 and does not affect databases that already exist. It does mean a staging branch cannot be rebuilt from
zero with `migrate deploy`.

## 5. Reconciliation (claims the code will never retry)

- `DATABASE_URL='<url>' npm run report:supplier-purchase-claims`: READ-ONLY. Lists `uncertain`, `claimed` older than 15
  min, and paid-not-placed claims, each with its action. Exit 2 if any.
- `npm run resolve:supplier-purchase-claim -- --key order:<id> --as placed --supplier-order <id> | --as rejected | --as refunded [--apply]`.
  - **Dry-run by default**; refused on production by accident.
  - Acts only from `claimed` / `uncertain`.
  - `rejected` is refused by the database if money left.
  - `refunded` means the money was returned **beforehand, outside** (wallet credited / transfer reversed).
- Decision rule: **look first** (supplier dashboard by reference, Stripe transfer by `purchaseClaimToken` metadata).
  An order exists → `placed`. No order and no money → `rejected`. No order but money left → return it, then
  `refunded`. Never re-run a purchase while in doubt.

## 6. Proof

| Suite | What | Result |
|---|---|---|
| `supplier-purchase-gate.test.ts` | policy table, guard, every path closed by default, AliExpress timeout = 1 call, CJ 5xx, Inngest retry | pass |
| `supplier-purchase-engine.test.ts` | engine sequence: retry, concurrent runs, crash after payment, resume, refusal / timeout after payment, insufficient balance, Stripe Connect, forged token, native adapter, China agents (2 concurrent = 1 call), reconciliation | pass |
| `supplier-purchase-inventory.test.ts` | no purchase marker outside the lock | pass |
| `scripts/sql/test-supplier-purchase-claim.ts` | the guard's exact SQL on PostgreSQL: claim races, **5 concurrent debits of one claim → 1 debit** (×3), two purchases on a wallet that covers one → 1 debit and never negative, **session killed mid-transaction → no stamp, no debit**, 5 database constraints | 25/25 |
| `scripts/sql/test-supplier-purchase-engine-race.ts` | **the real TypeScript code** (`sqlClaimStore`, `beginSupplierPurchase`, held-token guard, `executeSupplierPayment`) on PostgreSQL with concurrent sessions: 8 concurrent runs → 1 claim / 1 debit / 1 supplier call; crash + 3 concurrent resumes → 0 extra debit; overlapping multi-order purchases leave nothing half-claimed; table missing → refused | all pass |
| `scripts/sql/test-supplier-purchase-claim-migration.sh` | §4 | 16/16 |
| Mutations | unit level: policy, guard, AliExpress loop, inventory, China; PostgreSQL level: wallet stamp ignoring a payment (caught), partial multi-key claim (survived the first version of the test → test strengthened → caught) | all killed |

Run the PostgreSQL suites with
`PGHOST=/tmp PGPORT=55432 PGUSER=postgres PGDATABASE=affi npx tsx --conditions react-server scripts/sql/<suite>.ts`.
They run only on a local throwaway database.


## Queued placements re-check the channel when they run (defence in depth)

The batch engine checks the channels once, before paying and claiming. A BullMQ placement job runs later and is retried
with backoff. The adapters already re-check the policy when they continue a held claim (`guardSupplierPurchase` with
`heldToken`: CJ, partner REST, AliExpress), so a closed channel was already refused at execution. The worker
(`processPlaceSupplierOrderJob`) now ALSO checks the adapter channel before resolving the adapter, so a future adapter
that forgets the guard is still stopped: nothing is placed, the job ends without retry, the supplier order is FAILED
(`supplier_purchase_blocked:<reason>`), the marketplace orders go to MANUAL_REQUIRED, and a paid claim is stored
`uncertain` (never re-claimable). `supplier_payment` is not re-checked there: the engine's payment has already
happened. Log: `[supplier-purchase] place_order_blocked_at_execution`. Test: `lib/__tests__/place-order-worker-gate.test.ts`.

## Order money fence — never buy for an order nobody pays for any more (session B, stacked proposal)

**Gap found in review**: the claim guaranteed "at most once per order" but never looked at the order. The batch engine selects `status = 'paid'` orders, then claims, pays the supplier (wallet / Stripe Connect) and places the order — possibly minutes later in the BullMQ worker. A refund, cancellation or dispute landing in between stopped nothing (proven on PostgreSQL: 25 € debited and the supplier called for a refunded order). A `placed` claim on an order refunded afterwards was also invisible to the reconciliation (it only lists `claimed` / `uncertain`).

**Rule**: the order → money state machine's (`ordersBlockingSupplierPurchase`, #70–#73) — no second definition. `lib/supplier-purchase/order-fence.ts`:
1. **Claim**: the orders of every `order:` key are read `FOR SHARE` inside the claim transaction. Refund committed → refused (`order_not_purchasable`, detail `order_closed:<id>` / `order_unpaid` / `dispute_open` / `order_missing`); refund in flight → the claim waits for it, then refuses; a refund is never refused, only delayed by the claim transaction (milliseconds).
2. **Wallet debit**: same `FOR SHARE` read in the debit transaction — the money never leaves for a closed order.
3. **Stripe supplier transfer / held claim continued by the worker**: a plain read right before the call (cannot be inside a transaction). Closed meanwhile → no call; a paid claim becomes `uncertain`.
4. **After**: `report:supplier-purchase-claims` also lists `placed_on_closed_order`, `paid_on_closed_order`, `in_flight_on_closed_order` (exit 2) with the action (cancel at the supplier, recover the payment).

The engine does not push such orders back into `MANUAL_REQUIRED` (the refund / dispute flow owns them). Keys `blind:` / `china:` are not fenced (other tables, other rules). Residual window: between the last check and the supplier's answer — reported, not closable without the supplier.

Proof: `scripts/sql/test-supplier-purchase-order-fence.ts` (real PostgreSQL, the app's real claim store and guard, interleavings forced through `pg_stat_activity`; 24/24, 13 failures with the fence removed) and `lib/__tests__/supplier-purchase-order-fence.test.ts` (fence = machine on every status × settlement; memory store; report; engine).

## AutoDS auto-order was outside the lock (session B review)

`lib/autods/submit-paid-order.ts` calls AutoDS `/auto-order/order/create-external`: AutoDS BUYS from the source marketplace with the account's payment method, for every paid order of an AutoDS product, as soon as `AUTODS_API_KEY` is set — the 12th entry point, missing from §1's inventory. It also re-POSTed after a timeout / 5xx on the next trigger (duplicate purchase risk) and checked `status = 'paid'` only. Now: channel **`autods`** (closed by default, like the others), `guardSupplierPurchase` with key `order:<id>` (once per order, order money fence), timeout / 5xx = `uncertain` (never re-sent), 4xx = `rejected` (re-claimable; 429 still retryable), and checkout refuses an AutoDS line while the channel is closed (`loadPurchaseDependencies` → `autods/autods`).

**Commercial consequence to decide (owner)**: if `AUTODS_API_KEY` is set in production, AutoDS orders stop at deploy until `SUPPLIER_PURCHASE_CHANNELS` lists `autods` with a quota in `SUPPLIER_PURCHASE_DAILY_LIMITS` — exactly like the other channels. Checking whether the key is set needs read access to production variables (not done).

Tests: `lib/__tests__/autods-purchase-gate.test.ts` (4 of 5 fail on #35's file: closed by default, once per order, no re-POST after a timeout, refund-pending order refused) and the AutoDS case in `checkout-deliverability.test.ts`.

## AutoDS order feed — disabled by design (A's second review of #76: N1, N2)

The WooCommerce-compatible feed (`GET /wp-json/wc/v3/orders`, `…/orders/:id`) let AutoDS IMPORT paid orders and buy them on its side. That is a second AutoDS purchase path with **no claim and no daily quota** (N2), and with the direct API also on, an order in flight (`PENDING`) or `UNCERTAIN` (no AutoDS id yet) could be imported and bought twice (N1). A filter on `autodsStatus` would narrow N1 but not close it (the feed is a read; AutoDS may act on a list read before our API call). **Decision (founder, 02/12): the direct API is the only AutoDS purchase path.** The feed always answers an empty page / 404 and never reads orders; `AUTODS_WOOCOMMERCE_EXPOSE_ORDERS` is ignored (one `[autods-order-feed] legacy_flag_ignored` warning per instance if still set). The tracking PUT is unchanged.

Re-enabling it is a code change that must first provide: (1) a claim `order:<id>` per order BEFORE it is listed (same lock as the API — the two modes can then never buy one order twice); (2) the channel's daily quota consumed by each exposed order, atomically with that claim; (3) mutual exclusion with the direct API (refused while `AUTODS_API_KEY` is set); (4) the money fence + `whereOrderPurchasable()` + `autodsStatus IS NULL` on every listed order; (5) an owner decision recorded here.

## AutoDS direct API — supplier facts are never overwritten (R1, R3, R4)

- **R1**: `UNCERTAIN` / `FAILED` are written only while the order has no AutoDS id (`updateMany … autodsOrderId: null`): a signed webhook that attached the real id during the call is never undone (real PostgreSQL: the write waits for the attachment, then touches nothing).
- **R4**: the AutoDS id is written only if none is stored or it is the same one. A different id → kept as is, outcome `uncertain` (`autods_id_conflict`), ops alert (two AutoDS orders may exist). A 2xx **without** a readable id no longer stores OUR id as the AutoDS id (later webhooks could never find the order): the order stays `PENDING` without id, the claim `uncertain` (`placed_without_id`), never re-sent, attached by the next signed AutoDS webhook; its fulfilment facts are written (it was created).
- **R3**: a signed AutoDS event carrying our `sell_site_order_id` that cannot be attached (claim `rejected` after a manual resolution, another AutoDS id already on the order, …) raises an ops alert naming both ids and the claim state — it proves an AutoDS order exists.

## Before / after opening the `autods` channel — paid orders AutoDS has not bought

Read-only inventory: `scripts/sql/readonly/autods-paid-unsubmitted.sql` (tested on seeded data: `scripts/sql/test-autods-paid-unsubmitted.sh`). Run it in a read-only session, by the owner; Claude does not run it on production.

| Column | Meaning |
|---|---|
| `order_id`, `created_at`, `age_hours` | the order and how long it has been waiting |
| `order_status`, `settlement`, `fulfillment_status` | money / fulfilment state (always `paid` + an open settlement here) |
| `autods_status`, `bucket` | `never_submitted` (NULL), `in_flight_or_placed_without_id` (PENDING), `uncertain` (UNCERTAIN), `refused_by_autods` (FAILED), `other:*` |
| `claim_status`, `claim_supplier_order_id`, `claim_error`, `claim_updated_at` | the supplier-purchase claim `order:<id>` if any (`uncertain`, `placed` attached by webhook, `rejected`, …) |
| `product_id`, `autods_source_product_id`, `quantity`, `selling_price_cents` | what to buy |

Included: status exactly `paid` (case/space-insensitive), settlement not `REFUNDED` / `REFUND_PENDING_CLAWBACK` / `CANCELLED`, no `autodsOrderId`, physical (or unknown kind), product with `importSource = autods` and a `sourceProductId`. Excluded: closed, disputed, unpaid, already shipped / preparing, digital, non-AutoDS products, orders with an AutoDS id.

- **False positives**: an order AutoDS DID create but whose answer we never read (`PENDING`/`UNCERTAIN`) — check AutoDS by our id before any purchase; `FAILED` orders may have been bought by hand outside the platform.
- **False negatives**: products made AutoDS-eligible only by `AUTODS_ALLOW_ANY_SOURCE_PRODUCT_ID=1` (not `importSource = autods`) — run a variant without the `importSource` condition if that flag is set; orders already moved to `preparing` by another path; a database without the claim table (remove the join).

**Ops procedure** (manual, per row): (1) `never_submitted` → after opening the channel, the next payment trigger does not re-run for old orders: submit via the ops tool or buy by hand in AutoDS and record the id; (2) `in_flight…` / `uncertain` → search AutoDS by OUR order id (`sell_site_order_id`); found → record the id (or wait for the signed webhook), absent twice 30 min apart → `npm run resolve:supplier-purchase-claim -- --key order:<id> --as rejected --apply` then resubmit; (3) `refused_by_autods` → read the error, fix (address, stock, product), resubmit; (4) any row whose order gets refunded meanwhile → nothing to buy; if AutoDS has it, cancel there.

## Conditions to REOPEN the `autods` channel (all required — owner decision, session B 02/12)

1. #76 merged and deployed (the claim migration applied first, `schema:verify` green) — on `main` before #76 the AutoDS
   path has NO reservation and re-POSTs after a timeout / 5xx.
2. **C7 in place** (`BLOCK_KEY_FROM_SUPPLIER_EVENT_SQL`, `scripts/sql/test-autods-c7-block.ts`): a signed AutoDS event for
   an order without a blocking reservation blocks the key — no second purchase.
3. `AUTODS_WEBHOOK_SECRET` configured (without it no orphan event is attached nor blocked: fail-closed, but blind).
4. The inventory above run read-only and every `never_submitted` / `uncertain` row checked at AutoDS by our id
   (A's operational condition: the legacy feed may have been active in production).
5. Policy: `SUPPLIER_PURCHASES_ENABLED`, `autods` in `SUPPLIER_PURCHASE_CHANNELS`, a quota in `SUPPLIER_PURCHASE_DAILY_LIMITS` (start at 1–5) — values per `lib/supplier-purchase/policy.ts`.
6. The order feed stays disabled (code, not a flag).
7. A first order watched end to end (claim placed, AutoDS id attached, webhook applied, money invariants clean).
8. **Pre-call protection** (`lib/autods/pre-call-check.ts`): `AUTODS_LEGACY_FEED_RETIRED_AT` set to the moment the
   feed / manual era ended (unset = no order is ever sent). Orders created before it are never sent automatically
   unless a lookup adapter (search AutoDS by `sell_site_order_id`) proves they do not exist. Simulation
   (`scripts/sql/sim-autods-double-purchase.ts`): engine re-buying an order bought without a claim 834 → 0.
9. **No manual purchase in the AutoDS dashboard** outside the reservation: ops record it first
   (`resolve:supplier-purchase-claim`), otherwise a later engine run cannot know it exists without the lookup adapter.

## Effect of the CLOSED `autods` channel (default after #76)

| | Effect |
|---|---|
| Checkout, AutoDS product, `AUTODS_API_KEY` set | refused before payment (`PRODUCT_TEMPORARILY_UNAVAILABLE`, `CHECKOUT_DELIVERABILITY_MODE=enforce` by default) — the buyer is never charged for a line that cannot ship |
| Checkout, `AUTODS_API_KEY` NOT set | no AutoDS dependency: nothing changes (no AutoDS purchase path exists at all) |
| Listings already published | stay visible; only paying for them is refused (key set) |
| Paid orders not submitted yet | not submitted (guard refuses, no claim written) — listed by the inventory above |
| Orders in submission (`PENDING`, `UNCERTAIN`) | never re-sent; signed webhooks still attach them; the claim report / reconciler cover the uncertain ones |
| Refunds | never blocked (a refund depends on no claim); a purchase on an order refunded afterwards is reported (`placed_on_closed_order`) |
| Ops alerts | placed on a closed order, AutoDS id conflict, unattachable signed orphan event, uncertain > 2 h (reconciler, prototype) |

## Manual purchases go through the reservation (before the supplier call)

A person who buys an order by hand (AutoDS dashboard, supplier site) calls `reserveManualSupplierPurchase` first
(`lib/supplier-purchase/manual-reservation.ts`): same claim as the engine, path `manual.ops`. `already_placed` = do
NOT buy; `refused` = someone is buying or nobody knows (reconcile first); `reserved` = buy, then
`confirmManualSupplierPurchase(held, supplierOrderId)` or `closeManualSupplierPurchase(held, "not_bought" | "unsure")`.
Simulation (`scripts/sql/sim-autods-double-purchase.ts`, mode `c7_precall_adapter_manual_reserved`): 0 double purchase
out of 8 000 orders, healthy orders bought exactly once, under hypothesis H — the historical feed only bought at order
creation and is retired. A person who buys WITHOUT reserving is not stopped by code (operating rule); C7 still blocks
the key when the supplier's signed event arrives. No admin screen calls it yet.

### Human fulfilment gate (`MANUAL_PURCHASE_RESERVATION` = off | warn | enforce, default off)

`lib/supplier-purchase/human-purchase-gate.ts`, called by every route where a signed-in person moves an order to
preparing / shipped or registers tracking: supplier PATCH `mark_preparing` / `mark_shipped`, `POST /api/orders/[id]/mark-shipped`,
`POST /api/fulfillment/[groupId]/tracking` (every line of the group). `start` takes the reservation (`human:{actorId}`,
placed) or refuses `already_purchased` / `purchase_in_progress` / `order_not_purchasable` (409, code
`supplier_purchase_reservation`); `ship` after an ENGINE purchase is allowed and logged `tracking_after_engine_purchase`.
`warn` writes nothing and logs what enforce would refuse. Switching to `enforce` is an owner decision; the supplier UI
must translate the 409 code first (session C). `lib/__tests__/human-purchase-gate-inventory.test.ts` fails if a new
human route moves orders without the gate (signed webhooks are listed as machine paths, covered by C7).
