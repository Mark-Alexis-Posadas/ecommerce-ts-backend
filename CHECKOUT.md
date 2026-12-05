# Phase 5: transactional COD checkout

## Deployment status and read-only audit (2026-11-30)

The configured database was inspected through read-only commands. No application records,
indexes, topology or database roles were changed. Database identity and credentials are omitted.

| Prerequisite                          | Actual result                                                      |
| ------------------------------------- | ------------------------------------------------------------------ |
| Deployment                            | Writable replica set, logical sessions available                   |
| Server / feature compatibility        | MongoDB 7.0.34 / FCV 7.0; max wire version 21                      |
| Cart indexes                          | `_id_`; unique, nonpartial, nonsparse `{user:1}` named `user_1`    |
| Order indexes                         | `_id_`; nonunique `{user:1}` and `{user:1,createdAt:-1}`           |
| Duplicate cart owners                 | 0 groups                                                           |
| Duplicate cart lines per product      | 0 groups                                                           |
| Invalid cart owner BSON types         | 0                                                                  |
| Duplicate string-key order intents    | 0 groups                                                           |
| Required unique checkout intent index | **Missing: checkout fails closed with 503**                        |
| Real transaction/concurrency test     | **Not Verified**: no dedicated test URI or write opt-in configured |

Read-only readiness command, from the backend directory:

```sh
node -r ts-node/register src/scripts/checkCheckoutReadiness.ts
```

It disables automatic collection/index creation and prints only readiness/counts. Exit 0 means
the audited prerequisites are present, 2 means a deployment blocker, and 1 means the audit
could not complete. This command is not a transaction integration test. Backups, privileges
for transactional writes, operational majority durability/failover behavior, sharding placement,
and a complete audit of all legacy numeric data remain operator verification requirements.

## Required index: explicit operator approval, not executed

Stop/upgrade old checkout writers before deployment. Back up the intended database and repeat
the audits immediately before index creation. Investigate malformed legacy cart versions,
duplicate lines, unsafe quantities/prices/stock/sold, dangling references and existing string
idempotency keys without valid owner/intent metadata. Never silently merge or delete records.

In mongosh connected to the operator-verified intended database:

```js
db.carts.getIndexes();
db.orders.getIndexes();
db.carts.aggregate([
  { $group: { _id: '$user', count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } },
  { $count: 'duplicateGroups' },
]);
db.orders.aggregate([
  { $match: { idempotencyKey: { $type: 'string' } } },
  { $group: { _id: { user: '$user', key: '$idempotencyKey' }, count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } },
  { $count: 'duplicateGroups' },
]);
```

Only **after explicit approval** and a clean audit, deploy:

```js
db.orders.createIndex(
  { user: 1, idempotencyKey: 1 },
  {
    name: 'unique_checkout_intent',
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  },
);
```

Historical orders without keys are excluded. Runtime accepts an equivalent unique compound
index regardless of its name; sparse or incorrectly partial indexes are rejected. A full unique
compound index is also sufficient, but may block legacy records, so the partial index above is
the recommended deployment. The existing unique cart-user index already qualifies; do not
create a redundant one. In another environment without it, audit and approve deployment of
`db.carts.createIndex({user:1},{unique:true,name:'unique_cart_user'})` separately.

No `syncIndexes`, automatic migration, fallback checkout, or database repair is performed.
Order schema `autoIndex` and `autoCreate` are false. Readiness is checked on every placement,
including retries, and fails closed on missing privileges, unsupported topology or absent indexes.

## Request and response contract

Existing authenticated endpoint: `POST /api/orders`. Header: `Idempotency-Key: <UUID>`.
Keys are normalized to lowercase and scoped to the authenticated user. Maximum 100 cart lines.

```json
{
  "shippingAddress": {
    "firstName": "Test",
    "lastName": "Customer",
    "address": "123 Example Street, Building A, Unit 2",
    "city": "Manila",
    "postalCode": "1000",
    "phone": "09123456789"
  },
  "paymentMethod": "COD",
  "acceptedCart": {
    "cartId": "507f1f77bcf86cd799439011",
    "version": 3,
    "items": [{ "productId": "507f1f77bcf86cd799439012", "quantity": 1, "unitPriceCentavos": 1999 }]
  }
}
```

Shipping strings are trimmed, bounded and reject control characters; phone accepts 10–15
digits with an optional leading plus. Unknown request fields, CARD, GCASH, client totals and
arbitrary payment methods are rejected. Accepted prices are agreement checks, never price sources.

| Status | Contract                                                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| 201    | Confirmed order, `replayed:false`                                                                                                   |
| 200    | Same committed order for identical retry, `replayed:true`                                                                           |
| 400    | `INVALID_CHECKOUT`, field errors for shipping/snapshot/key validation                                                               |
| 401    | Existing authentication middleware rejects missing/invalid/expired credentials                                                      |
| 409    | `EMPTY_CART`, `CART_CHANGED`, `UNAVAILABLE_CART`, `INSUFFICIENT_STOCK`, `INVALID_CART`, `DUPLICATE_CARTS` or `IDEMPOTENCY_CONFLICT` |
| 503    | `CHECKOUT_NOT_READY`, `CHECKOUT_BUSY`, or `CHECKOUT_UNCERTAIN`                                                                      |
| 500    | Safe `CHECKOUT_ERROR`; retry the same key/details                                                                                   |

Conflicts include a current cart snapshot when available. Clients refresh and review again for
definite cart conflicts. Conflicting key reuse requires retrying the original intent, not blindly
allocating another key. A duplicate-key race is reconciled to the existing committed order; if
it is not yet observable, return 503 with the same-key retry instruction. Errors expose no raw
MongoDB error, credentials or stack. Confirmed responses retain existing order fields, peso
prices and totals; they omit internal idempotency keys and intent hashes.

`GET /api/orders/my` and `GET /api/orders/:id` retain owner-scoped database filters. Inaccessible
or absent orders remain 404. No admin all-orders endpoint or fulfillment operation was added.

## Service, concurrency and recovery

1. Controller authenticates and validates Zod input/key. Repository verifies topology/indexes.
2. Look up an already committed owner/key before checking a now-empty cart. Compare its SHA-256
   fingerprint over canonical shipping, COD, cart ID/version and sorted accepted item prices/quantities.
3. Read/reprice the cart without initializing or mutating it. Reconcile again if another request
   committed between the initial lookup and preflight. Reject stale/invalid snapshots.
4. Start a bounded driver transaction with snapshot reads, majority writes and primary preference.
   Recheck the key, cart, products, categories and accepted snapshot inside the transaction.
5. Write category revision fences in deterministic order. This makes availability changes conflict
   with checkout rather than relying on a read-only category snapshot. This internal field is hidden.
6. In deterministic product order, conditionally match active status, category, base price/discount,
   safe sold quantity and `stock >= quantity`; atomically increment sold and decrement stock.
7. Create immutable product/name/image/quantity/price/line-total and complete shipping snapshots.
   Store integer-centavo subtotal/total, compatible pesos, unpaid COD, pending fulfillment,
   `stockDeducted:true`, checkout version, intent key/hash and timestamps.
8. Clear the same owner's entire accepted cart only with its matching version; increment the version.
   A mismatch aborts all preceding writes. Every transaction operation uses the same session;
   operations within that session are sequential, not Promise.all.
9. The driver retries eligible aborted transactions, re-running validation (at most three callbacks).
   Unknown commit acknowledgements use driver commit retry rules, not manual stock retries. After
   an unexpected transaction failure, reconcile with a primary majority read by owner/key.
   If still uncertain, fail closed and retain the original key/payload for a later retry.

Transaction timeout is 20 seconds with 5-second commit time; HTTP checkout timeout is 30 seconds.
Pricing reuses Phase 4 `serializeCart` and BigInt-based `cartPricing`. Free discounts remain zero.
No shipping charge, tax, stock reservation, variant inventory, cancellation, fulfillment or collection
was introduced. Category fences can serialize unrelated purchases in a popular category; measure
contention before production rollout. Guarantees require verified indexes, working transactions and
all deployed writers honoring the stock/cart protocols; external/manual/old writers can bypass them.

Historical orders are read without rewrite. New checkout-version documents validate monetary and
required snapshot consistency. Legacy peso fields stay supported. Immutability is enforced through
Mongoose paths, not against arbitrary direct database administrator writes.

## Storefront recovery and confirmation

Checkout displays server cart prices and performs an explicit review then confirmation. Changing
shipping, quantity, version or price invalidates that review. Before HTTP, it writes the key and
exact normalized intent to per-account sessionStorage. It retains shipping/key/payload across
timeouts, refreshes and recoverable failures. Retry is enabled even if the current cart is empty,
because the original attempt may already have committed. Unknown outcomes lock shipping edits.
Definite cart conflicts clear the aborted attempt, refresh the cart, and require a fresh review.
Confirmed success clears the saved attempt, refreshes cart state and navigates to
`/order-success/:id`. That page loads the owner's real order with loading/404/error handling,
snapshot items, recipient/address, actual reference/date, COD/unpaid/pending status and working links.

Session storage contains shipping PII and the intent, never credentials/tokens. It lasts for the
tab's session and is removed on success or a definite rejection. It is namespaced by account and
cannot be used under another account. Do not close/clear storage or start an unrelated attempt
after an uncertain response; retry the original attempt or reconcile order history with support.
Browser data loss cannot recover a discarded key; an operational reconciliation procedure is needed.
Cross-tab requests still depend on backend transactions and indexes, not button state.

## Tests and integration deployment gate

Run `npm test` plus format/type/lint checks. Isolated tests exercise the actual service, Zod
contracts, repository write predicates/session options, HTTP auth/status/replay handling, rollback
double, competing buyers, duplicate submissions, ambiguous acknowledgements, stale versions/prices,
zero discounts, historical/new snapshots, immutable paths, persisted client attempts and page actions.
These are not proof of real MongoDB isolation, failover or durability. Browser DOM/end-to-end
checkout is **Not Verified**. No live account checkout or production writes were attempted.

`tests/checkout-mongo.test.cjs` is skipped by default. To authorize isolated integration writes,
configure `SHOPZONE_TEST_MONGO_URI` with a **dedicated test replica set**, separately from MONGO_URI,
and set `SHOPZONE_ALLOW_CHECKOUT_INTEGRATION=1` in the operator's terminal. Then run:

```sh
node --test tests/checkout-mongo.test.cjs
```

The opt-in test creates a random `shopzone_checkout_test_<random>` database, creates indexes only
there, verifies competing purchases, duplicate retries and rollback, and drops only that exact new
database afterwards. The test must not be aimed at production infrastructure. Never set these
test variables on the production server. It does not test actual network-induced ambiguous commits;
that still needs a dedicated failure-injection staging exercise.

Production readiness is blocked until the approved unique index and real integration/browser
checks are completed. Phase 6 is not started; do not implement cancellation, returns, fulfillment
or COD collection without separate authorization.

## Actual implementation verification (2026-11-30)

- All three applications: format:check, typecheck and lint pass with zero violations/errors/warnings.
- Both frontend production builds pass. Admin retains the existing large-chunk warning.
- Backend npm test: 72 tests total, 71 passed, 0 failed, 1 skipped. All 45 previous regressions pass.
- The skipped test is real replica-set concurrency/rollback integration: no dedicated test URI or
  explicit isolated-write opt-in was configured. It is not a successful real transaction test.
- Runtime read-only readiness reports transactions=true, indexes=false, zero duplicate groups.
  Exit 2 correctly identifies the index deployment blocker. No live checkout was executed.
- Application Git diffs pass whitespace checks. Admin has no modifications. No dependency,
  environment, credential, lockfile, database or topology changes were made by this implementation.
- Rendered browser/DOM behavior, failover, unknown-commit failure injection and real transactional
  inventory guarantees remain Not Verified. Unit and mocked tests do not close those deployment gates.
