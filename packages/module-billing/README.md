# `@appstrate/module-billing`

The billing module sells Appstrate usage. It adds Stripe subscriptions, credit quotas, usage
metering and billing managers. It is opt-in and Apache-2.0, like the rest of the repository.

A **credit** is the billing unit: 1 dollar = 1000 credits (`CREDITS_PER_DOLLAR` in
`src/credits.ts`). Only usage paid with a platform-provided model is billed. Usage paid with an
organization's or a member's own model credential is never debited.

## Enable it

1. Append `@appstrate/module-billing` to `MODULES`.
2. Set `DATABASE_URL`. The module needs PostgreSQL and refuses to start on PGlite.
3. Set the four `STRIPE_*` variables.
4. Point a Stripe webhook endpoint at `POST /api/billing/webhooks` (events [below](#stripe-events)),
   on the API version pinned by `STRIPE_API_VERSION` (`src/stripe/client.ts`).

Absent from `MODULES`, the module is never imported: no routes, no `billing:*` permissions and no
Stripe code. It ships inert in the platform image.

The four `STRIPE_*` and four `BILLING_RECONCILIATION_*` variables are validated by the module's own
Zod schema (`src/env.ts`) and documented in `docs/ENV.md`.

`@appstrate/core` is a `workspace:*` dependency, so there is no npm publish and no peer range to
keep in step.

Some stored names carry an `ee` prefix: the `ee_*` tables, the `drizzle.ee_migrations` journal and
the `ee-stripe-subscription:` advisory-lock key. Deployed databases hold them, so they keep their
spelling. A new name never uses it.

## What it adds to the platform

The module implements `AppstrateModule` from `@appstrate/core/module`, and the platform loads it at
boot (`apps/api/src/lib/modules/`). A module declared in `MODULES` but not installed stops the boot.

| Contribution                | What it is                                                                                                                                      |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `init()`                    | Checks the environment, migrates the tables, seeds the billing cursor and starts the sweeper                                                    |
| `createRouter()`            | The [routes](#routes) below, plus their OpenAPI paths, tags and schemas                                                                         |
| `hooks.beforeUsage`         | The [admission gate](#admission-gate) for runs and chat                                                                                         |
| `events`                    | `onOrgCreate` (free tier), `onOrgDelete` (final billing, Stripe cancellation), `onOrgMemberRemove` (billing manager and Stripe contact cleanup) |
| `permissionsContribution()` | `billing:read` (owner, admin, member) and `billing:manage` (owner, admin), org level. A guest holds neither                                     |
| `principalPermissions`      | The same two permissions for [billing managers](#billing-managers)                                                                              |
| `emailOverrides`            | Branded verification, invitation, magic-link and reset-password emails                                                                          |
| `features`                  | `billing: true`, which makes the dashboard show plan, usage and checkout                                                                        |
| `shutdown()`                | Stops the sweeper, waits for the pass in flight and closes the database pool                                                                    |

The two permissions are session-only: no API key or end user can hold them.

The module does not own these:

- **Custom space roles.** `/api/roles` is platform code, gated by `roles:*` alone (RBAC spec §9).
  Do not gate it on a plan here.
- **Signup rules.** Domain allowlist, invitation-only signup, platform admins and the bootstrap
  owner live in the platform's `evaluateSignupPolicy`. The module has no `beforeSignup` hook.

### Routes

| Route                               | Permission       | What it does                                            |
| ----------------------------------- | ---------------- | ------------------------------------------------------- |
| `GET /api/billing`                  | `billing:read`   | Plan, usage, status, offered upgrades                   |
| `POST /api/billing/checkout`        | `billing:manage` | Stripe Checkout for a new subscription (5/min)          |
| `POST /api/billing/plan`            | `billing:manage` | Moves the existing subscription to another plan (5/min) |
| `POST /api/billing/portal`          | `billing:manage` | Stripe Customer Portal session (5/min)                  |
| `GET`, `PUT /api/billing/managers`  | `billing:manage` | Lists or replaces the billing managers                  |
| `GET`, `PATCH /api/billing/contact` | `billing:manage` | Reads or changes the billing contact                    |
| `POST /api/billing/webhooks`        | Stripe signature | Stripe events                                           |

Checkout, plan change, manager and contact writes are recorded in the platform audit log.

## Plans

| Plan    | Credits | Price  | File storage |
| ------- | ------- | ------ | ------------ |
| free    | 5,000   | $0/mo  | 1 GiB        |
| starter | 20,000  | $29/mo | 20 GiB       |
| pro     | 80,000  | $99/mo | 100 GiB      |

Plans are declared in `src/config.ts`. Each has a `tier` (0, 1, 2) for upgrade ordering.

The free tier is granted once per email address, and its credits never renew. An alias of an address
that already claimed it (`+tag`, or dots on Gmail) gets an account with 0 credits.

The module writes each plan's storage limit to the platform (`setFileStorageLimit`), at every plan
change and again once an hour. Going below current usage blocks new writes and removes nothing.

## How billing works

Two mechanisms, with separate jobs:

- the **admission gate** only reads. It refuses new usage an organization cannot pay for;
- the **sweeper** is the only biller. It reads what was spent and debits it afterwards.

### Admission gate

The platform calls `beforeUsage` before each metered operation and reports facts, never a price:

| Field              | Values                          | Meaning                                              |
| ------------------ | ------------------------------- | ---------------------------------------------------- |
| `context`          | `run`, `chat`                   | What is being admitted                               |
| `credentialSource` | `system`, `org`, `user`, `null` | Who pays the model                                   |
| `executionPlane`   | `platform`, `remote`            | Whose machine runs it                                |
| `runningCount`     | runs only                       | Runs in flight, this one included                    |
| `timeoutSeconds`   | runs only, may be `null`        | The run's time limit; `null` when no compute is owed |

The module then:

1. Admits at once, without reading the database, when the platform funds nothing: a model it does
   not pay for, on a `remote` machine. Such an organization may have no billing account.
2. Quotes a price (`quoteUsage`). Model: 200 credits × `runningCount` for a run, 20 for a chat turn,
   and 0 unless `credentialSource` is `system`. Compute: its rates are 0 today.
3. Checks the quote against the account (`checkQuota`), in the order of the table below.

| Condition                                     | Refused when           | Code (HTTP 402)        |
| --------------------------------------------- | ---------------------- | ---------------------- |
| No billing account                            | the quote is above 0   | `quota_exceeded`       |
| Subscription `unpaid` or `paused`             | always                 | `subscription_blocked` |
| Subscription `canceled`, `incomplete_expired` | the quote is above 0   | `subscription_blocked` |
| Balance                                       | quote > `quota − used` | `quota_exceeded`       |

A quote equal to the remaining balance is admitted. `past_due` is admitted while Stripe retries the
payment.

The gate **fails closed**. When the billing tables cannot be read, it answers 500 and blocks the run
or chat turn. An unreadable billing database therefore pauses new usage.

The quota is a soft cap: usage already admitted is billed in full, even past the quota.

Compute is not charged yet. To charge it, set `COMPUTE_CREDITS_PER_RUN_SECOND` and
`COMPUTE_CREDITS_PER_CHAT_TURN` in `src/config.ts`; nothing else changes.

**Known over-quote.** A raw call to `/api/llm-proxy` for a run is admitted one call at a time
(`timeoutSeconds: null`). Each such call is quoted the full per-run estimate, so an agent making many
calls is gated early. The error is in the safe direction. Fixing it needs `BeforeUsageParams` to tell
a launch from a call, which is a core contract change (`billing/usage-quote.ts`).

A platform run's own inference goes through `/internal/llm-proxy` and is not admitted again: the
launch was.

### The billing sweeper

The platform appends what each model call cost to its `llm_usage` ledger. Every 5 minutes (with
±15 % jitter) the sweeper reads it through `services.usage.list`, never by SQL join.

The ledger has two kinds of row. A **proxy** or chat row is one call, final when written. A
**runner** row is one growing total per run, final (**settled**) only when the run ends.

One pass does this:

1. Reads from the **watermark** (the last processed ledger id), minus a replay window, one batch.
2. Stops before the first unsettled row that the platform pays for. Unsettled rows of other payers
   are passed over.
3. Claims each settled `system` row in `ee_billed_llm_usage`, with its `pricing_status`.
4. Adds the cost to the run's or chat session's record, and debits the difference in credits.
5. Advances the watermark in the same transaction. On error, nothing moves and the next tick
   retries.

A tick repeats passes while the batch comes back full and the watermark moves, up to 50 times.

**Rounding.** Each context keeps its cumulative dollars, and a pass debits the new total in credits
minus what was already debited. Fractions of a credit carry forward instead of being lost. Rows with
no run or chat session share one `unattributed` record per organization.

**Unpriced rows.** Only `priced` and `partial` rows are charged. A `partial` cost is a floor, so it
under-charges. `unpriced` and `unknown` rows are claimed for 0 credits: their zero cost means "could
not price", not "free". Each pass logs one `error` naming the counts and the organizations.

**Who writes what.** A platform run on a platform-provided model has proxy rows only
(`runs.inference_route = 'proxy'`). A remote run resolves no platform model, so its runner row is
never debited. `usage.list` drops that runner row when the same run also has proxy rows.

#### No double billing

A ledger row is claimed once: its id is the primary key of `ee_billed_llm_usage`. Claims are never
purged, so re-reading a row debits nothing, even after you rewind the watermark by hand. The
watermark only moves forward.

#### Late, stuck and orphaned rows

| Case                                              | What prevents the loss                                                                                            |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| A row is committed after a later id was processed | Each pass re-reads `BILLING_RECONCILIATION_REPLAY_WINDOW` ids (default 200) below the watermark                   |
| A paid row is not settled yet                     | The sweep waits on it, for every organization. It is a delay, not a loss                                          |
| The organization has no billing account           | The usage is recorded, logged at `error` and left for [`repair:account`](#an-organization-has-no-billing-account) |
| The organization is being deleted                 | A final drain bills its rows first (`billing/org-drain.ts`)                                                       |

A serial id is assigned at insert but visible only at commit, hence the first case. A wait can also
sit below the watermark, on a late row the replay window recovered. It is deliberate: moving on would
let the row leave the window before it settles.

#### First start

At its first boot the module sets the watermark to the platform's **settled frontier**: the highest
id below which every row is settled. It does so in `init()`, before the server takes traffic.

The same id is stored as `floor_id`. No pass ever reads at or below it, so earlier history is never
billed. Settled rows above it are billed, including those from before the module was enabled.

#### What the sweeper logs

Each tick writes one line, `billing sweep tick complete`.

| Signal                                   | Meaning                                                                |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| `cursorTo` unchanged while usage accrues | Billing is behind                                                      |
| `stalledOnId`                            | The row the sweep waits on                                             |
| `stalledBelowWatermark: false`           | A run in progress at the front of the ledger                           |
| `stalledBelowWatermark: true`            | A late row held for by the replay window; check its run is progressing |
| `replayBilled > 0` (`warn`)              | The replay window recovered revenue                                    |
| `orphanedOrgs`, `unpriced` and the like  | Revenue not charged, see above                                         |
| 3 failed ticks in a row (`error`)        | Usage is not being billed                                              |

### Organization deletion

The platform refuses to delete an organization with a run in progress, then awaits `onOrgDelete`,
then deletes. The module:

1. Bills the organization's settled rows, without moving the global watermark. The drain stops after
   50 batches and logs a warning if rows remain.
2. Sets `cancel_requested_at` on the account.
3. Cancels the Stripe subscription.
4. Deletes the account, usage records and billing managers once Stripe confirms. The free-tier claim
   is kept.

If Stripe does not confirm, the rows stay and every tick retries, even when metering is paused.
Deleting them would lose the subscription id, and Stripe would keep charging for a deleted
organization.

A subscription Stripe no longer has counts as confirmed. So does its "already canceled" answer,
matched exactly so that another 400 still counts as a failure (`stripe/cancel.ts`).

## Subscriptions and Stripe

### Checkout creates, `/plan` moves

Stripe Checkout always creates a subscription. Completing it for an organization that already has
one would charge the customer twice, so the server enforces which route applies:

| Subscription                             | Route to use | The other route answers      |
| ---------------------------------------- | ------------ | ---------------------------- |
| None, `canceled` or `incomplete_expired` | `/checkout`  | `409 no_active_subscription` |
| `active`, `trialing`, `past_due`         | `/plan`      | `409 subscription_exists`    |
| `unpaid`, `paused`, `incomplete`         | `/portal`    | both refuse                  |

`GET /api/billing` returns `plan_action` (`checkout`, `plan-change` or `portal`), computed by the
same function (`planAction()` in `config.ts`). Moving to the free plan is a cancellation, done in the
Customer Portal.

`/plan` swaps the price of the existing subscription item, with prorations. It must send the item id:
a price alone would add a second item. It writes nothing locally. The
`customer.subscription.updated` event applies the change, so the answer may still show the old plan.

### Stripe events

| Event                           | Effect                                                                             |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| `checkout.session.completed`    | Attaches the subscription and its quota; emails `subscription-confirmed`           |
| `customer.subscription.created` | Attaches a subscription created outside Checkout                                   |
| `customer.subscription.updated` | Applies status, plan and period; emails `cancellation-confirmed` or `plan-changed` |
| `customer.subscription.deleted` | Back to free with 0 credits; emails `subscription-expired`                         |
| `invoice.paid`                  | Sets quota and period; resets used credits on a renewal; emails `payment-receipt`  |
| `invoice.payment_failed`        | Emails `payment-failed`                                                            |
| `customer.source.expiring`      | Emails `card-expiring`                                                             |
| `charge.dispute.created`        | Logs a warning for manual review                                                   |

The sweeper also sends `quota-warning` when a debit takes usage past 80 % of the quota.

Each event id is processed once (`ee_stripe_events`). A claim left unfinished for 5 minutes is
released for Stripe's next retry.

### Which account an event may write

Stripe does not order events, and `metadata.orgId` is the same on an old and a new subscription. So
an event writes an account only if the condition below holds. The condition is part of the `UPDATE`,
so two handlers cannot both win. An event that matches no row is logged and changes nothing.

| Event                                          | The account must                        |
| ---------------------------------------------- | --------------------------------------- |
| `subscription.updated`, `subscription.deleted` | carry this subscription id              |
| `subscription.created`                         | hold no subscription                    |
| `checkout.session.completed`, `invoice.paid`   | hold no subscription, or carry this one |

"Holds no subscription" means no id, no status, or a status Stripe no longer keeps. A lost
`deleted` event leaves a dead id behind, and this rule lets the next checkout replace it.

The three attaching events read the live subscription first and ignore an ended one. A checkout that
loses the attach to another subscription cancels its own duplicate.

Handlers take a PostgreSQL advisory lock on the subscription id before that live read. A cancellation
then waits for an attach in flight and clears it. Emails and storage limits run after commit.

### Subscription status

`subscriptionStatus` caches Stripe's status while a subscription is attached.
`customer.subscription.deleted` sets it to `null`, the free state, without granting credits again.
The status sets live in `config.ts`.

## Billing managers

A billing manager holds `billing:read` and `billing:manage` without being an owner or admin. It is a
grant to one person, not a role: `billing` is module vocabulary, so core's `org_role` enum does not
carry it (RBAC spec §10).

`PUT /api/billing/managers` replaces the whole list. It answers 400 for:

- a user who is not a member of the organization;
- an owner or admin, who already holds both permissions.

The platform caches each person's grants for 10 s, so every write invalidates the people added and
removed. A member who leaves the organization loses their row, so a later invitation does not
restore the grant.

## Billing contact

The contact decides where the paperwork goes. It has `billing_email` and up to 5 `billing_cc`
addresses. Neither needs a platform account.

- A new organization gets its creator's address, as typed.
- When `billing_email` is empty, the organization's owners receive the mail, looked up at send time.
- Billing emails go to `billing_email` (or the owners), the CC list and the billing managers, without
  duplicates. Admins are not recipients by role.
- Each email is written in the recipient's account language, French without an account.

Stripe gets the same primary address on its customer, so its own receipts arrive. The update is
best-effort, after the local save. When the owner who served as fallback leaves, the address is sent
to Stripe again.

The module asks the platform for `getOrgOwnerEmails` and `getOrgMembers`
(`src/platform-org-queries.ts`). `getOrgMembers` omits ids that are not members.

## Operating

### Turning the module off and on

Removing the module from `MODULES`, or setting `BILLING_RECONCILIATION_INTERVAL_SECONDS=0`, stops
the sweep. The platform keeps writing to `llm_usage`.

**When it resumes, the whole gap is billed** against today's quotas, and this cannot be undone. So
the module refuses to boot when both are true:

- the sweep last confirmed the watermark more than `BILLING_RECONCILIATION_MAX_GAP_SECONDS` ago
  (default 1 day);
- more rows are waiting than one tick can process.

Choose one:

- **Forgive the gap:** run `DELETE FROM ee_billing_cursor;` and boot. The watermark is set again at
  the current settled frontier. This is the usual answer when customers were told billing was off.
- **Bill the gap:** set `BILLING_RECONCILIATION_MAX_GAP_SECONDS` above the age in the error (`0`
  disables the check). Rehearse it first.

With the interval at `0`, the module is still loaded: the gate, the events and the retry of pending
cancellations keep working. Removing it from `MODULES` costs more:

- organizations created meanwhile have no billing account. Their first paid usage is refused until
  you repair them;
- usage of organizations deleted meanwhile is gone with their ledger rows.

### An organization has no billing account

It happens when the organization was created with the module off, or when `onOrgCreate` failed. From
`packages/module-billing`, with `DATABASE_URL` and the `STRIPE_*` variables set:

```sh
bun run repair:account -- <orgId> <ownerEmail>
```

The command creates the account (through the same free-tier claim, so no second free tier) and sets
`credits_used` to the usage recorded while it was missing. It refuses an organization that already
has an account: after a renewal, that sum would overwrite a legitimate reset.

### Changing stored data

`drizzle/migrations/*.sql` describes the schema only and runs on every database with this module. A
one-time rewrite of rows goes in `scripts/migration/<NNNN>-<slug>.{sql,ts}` at the repository root,
run by an operator (`docs/NO_TRANSITIONAL_CODE.md` §2).

`bun run verify:no-migration-dml` enforces this here too. `0001_cursor_billing` and
`0003_normalize_free_subscription_status` are exempt (`BILLING_GRANDFATHERED`); that list may
shrink, never grow.

These tables hold money. Rehearse any change to `credits_used`, `credit_quota`, `cost_credits` or
`cost_usd` on a restored copy: the sweep debits the difference against the stored total, so a
rewritten total re-bills or under-bills.

## Data model

The tables are in the platform database. `init()` applies `drizzle/migrations` and records them in
`drizzle.ee_migrations`, separate from the platform's journal. No foreign key crosses to a platform
table, and the core schema declares no `ee_*` table.

| Table                 | Content                                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `ee_billing_accounts` | One per organization: plan, credits used and quota, Stripe ids and status, contact                   |
| `ee_usage_records`    | One per `(context_type, context_id)`: cumulative `cost_usd` and debited `cost_credits`. Never purged |
| `ee_billed_llm_usage` | One claim per billed ledger row, with its `pricing_status`. Never purged                             |
| `ee_billing_cursor`   | One row: the watermark and `floor_id`                                                                |
| `ee_stripe_events`    | Processed Stripe event ids                                                                           |
| `ee_free_tier_claims` | Email addresses that claimed the free tier                                                           |
| `ee_billing_managers` | `(org_id, user_id, added_by, created_at)`                                                            |

`cost_usd` is `numeric(24,12)` because the difference billed must be exact.

## Code layout

```
packages/module-billing/
├── src/
│   ├── index.ts               # The module (default export), QuotaExceededError, emailOverrides
│   ├── openapi.ts             # OpenAPI paths, tags, schemas
│   ├── config.ts              # Plans, quote rates, subscription status sets
│   ├── credits.ts             # Dollar to credit conversion
│   ├── env.ts                 # Zod schema of the STRIPE_* and BILLING_* variables
│   ├── db.ts                  # Drizzle client and migrator
│   ├── platform.ts            # Holds the PlatformServices received at init
│   ├── platform-org-queries.ts
│   ├── http-errors.ts         # RFC 9457 errors
│   ├── logger.ts
│   ├── billing/               # Sweeper, usage recorder, quote, quota check, org drain and
│   │                          #   cancellation, managers, contact, repair, storage limit
│   ├── stripe/                # Client, checkout, plan change, portal, cancel, webhooks
│   ├── emails/                # Recipients, layout, registry, send, 12 templates
│   ├── onboarding/            # Organization created, deleted, member removed
│   ├── routes/billing.ts
│   └── scripts/repair-account.ts
├── drizzle/                   # schema.ts, drizzle.config.ts (ee_* tables only), migrations/
└── test/
```

The package's named exports are `QuotaExceededError` and `emailOverrides`, beside the module itself.

## Testing

```sh
bun test packages/module-billing              # from the repository root
cd packages/module-billing && bun test        # same thing, same root preload
```

The root preload (`test/setup/preload.ts`) discovers this package like any `packages/module-*`, and
runs its real `init()` against the test PostgreSQL.

- `test/requirements.ts` declares `{ postgres: true }`. Under `TEST_TIER=0` the module's tests are
  not collected, and the runner says so.
- It also sets `BILLING_RECONCILIATION_INTERVAL_SECONDS=0`, so no sweep bills seeded rows. Tests call
  the sweep functions themselves.
- `useBillingTestSeams()` (`test/helpers/setup.ts`) disarms the maintenance tick and installs an
  in-memory ledger and organization directory. Integration test files call it at the top.
- `test/tables.ts` lists the tables that `truncateAll()` clears.

### The Stripe mock and its limits

Tests run against a hand-written Stripe (`test/helpers/stripe.ts`) that records each request. It
checks what the module **sends**. It cannot prove what Stripe returns, because the answers are ours.

A fixture written from a stale belief passes: Stripe puts `current_period_end` on the subscription
item, and a fixture keeping it at the top level would leave every test green while production reads
`null`. Two checks close the gap.

**Typed fixtures, no key needed.** `Fixture<T>` is a deep partial of the SDK type: a fixture may omit
a field, but every field it has must exist on the real type. A `stripe` upgrade that moves a field
then fails the typecheck. One blind spot: TypeScript does not check spread properties, so write
fixture fields directly.

**Live contract suite, test-mode key.** `test/live/stripe-contract.test.ts` checks:

- every field path in a fixture exists on the live object, for subscription, customer, checkout
  session, portal session and invoice;
- every path production reads exists on both;
- `subscriptions.update` replaces the priced item;
- the error classes the routes branch on;
- every enabled webhook endpoint renders the pinned API version. The SDK pin governs only what a
  `retrieve` returns.

The API version is pinned once, `STRIPE_API_VERSION` in `src/stripe/client.ts`, so an SDK upgrade
fails the typecheck until you update it. The suite creates and deletes a customer and a subscription:

```sh
STRIPE_LIVE_SECRET_KEY=sk_test_… bun test packages/module-billing/test/live
```

Without the variable it skips. It refuses a key that does not start with `sk_test_`. It deliberately
ignores `STRIPE_SECRET_KEY`, so that a developer's `.env` never creates Stripe objects by accident.

In CI, `.github/workflows/stripe-live.yml` runs it weekly, on demand, and on pushes and pull requests
touching the module. A fork or Dependabot pull request cannot read the key and skips; the push to
`main` then runs it. A missing key fails a push, scheduled or manual run.
