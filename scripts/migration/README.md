# `scripts/migration/` — one-off data tasks

Operational scripts that rewrite row **contents** once, against the deployments
that need it, and are then finished. They are **not** replayed, **not** part of
boot, and **never** live in `packages/db/drizzle/`. An operator runs them, with one
exception: a deployment whose data is disposable (staging) has the compose
`appstrate-data-scripts` service apply the pending ones before the platform starts
(`MIGRATIONS_DATA_SCRIPTS=apply-disposable-data`, `docs/NO_TRANSITIONAL_CODE.md` §2).

See [the migration policy](../../docs/NO_TRANSITIONAL_CODE.md) for the boundary between schema changes and operator-run data changes.

For a deployment crossing beta.58, rehearse from its own database and use the
per-script preflights below. Check the OAuth client authentication methods before
installing the new image. Resolve duplicate model bindings and pending invitations
before the unique indexes are created. Schedule the billing transfer with the
platform stopped. Script `0010` refuses a target that already contains billing rows.
Preserve the target backup for recovery. Run the RBAC and package-home backfills at their documented
schema boundaries, and run `0014` before `0016`. The optional `0015` provisions
personal spaces for existing members who have not returned since the upgrade.

## Release beta.77 — order of operations

A deployment upgrading from `v1.0.0-beta.76` to `v1.0.0-beta.77` follows this order once. The order
only: each step's detail, counts and rollback are in its `Detail` section below and in the root
`CHANGELOG.md` (Operators). Where each command runs: "Where each command runs" under "Release
beta.67" below; the `deploy/` form this release needs is at the end of this section.

**Before the deploy, on the running release:**

1. Under `SANDBOX_ADAPTER=docker`, check the host's Docker Engine: 29.7.1 or newer
   (`docker version`). Under `firecracker`, the `appstrate-runner` daemon is upgraded in the same
   window as the platform.
2. `0075` dry run with the release's image, read-only: the instance's `PROXY_URL` and
   `SYSTEM_PROXIES`, and every stored proxy, choice and grant `--apply` will clear ("Detail — Run
   proxy selection retired", step 1).
3. Set the environment the release reads: `SANDBOX_ADAPTER` (`docker`, or `firecracker` with its
   module; it has no default, and `RUN_ADAPTER` is not read), `PROXY_URL` as an `http://` URL or
   unset, `SYSTEM_PROXIES` removed.
4. A Compose install takes the release's `docker-compose.yml`, not only its `APPSTRATE_VERSION`:
   the previous file pulls `appstrate-pi`, which the release does not publish.

**The window — the app stays stopped from step 1 to step 7:**

1. Drain the runs (a run in flight at the stop is ended `failed`, not resumed), stop the app and
   `pg_dump` the platform database (drizzle `0135` is one-way).
2. `0073` dry run, then `--apply` unless both counts are 0, **before the migrations**: drizzle
   `0135` drops the column it reads, and refuses to apply while a row it deletes remains.
3. Run the migrations alone: drizzle `0135` to `0138`.
4. `0071` dry run, then `--apply`.
5. `0074` dry run, then `--apply`. The dry run converts every conversation and rolls back, so it
   takes as long as the apply; `--apply` commits by batches and resumes where it stopped.
6. `0075` dry run (it exits 1 while anything is left to clear), then `--apply`.
7. Start the app. It refuses to boot, naming the script, while `0071`, `0074` or `0075` has work
   left.

On an embedded database the platform applies the migrations itself: run `0073` with the platform
stopped, start it (it migrates, then stops itself on `0071`), run steps 4 to 6, start it again.

**After the deploy:** remove `RUN_ADAPTER`, `PI_IMAGE` and the sidecar variables the release no
longer reads from the environment (root `CHANGELOG.md`, Operators). `0072` is not run: `0074`
applies its rewrite to every row it converts.

**`deploy/` (Coolify), upgrading from beta.76:** the stopped application container's environment
is refused as it stands. It carries the `APP_VERSION` its own image baked (`v1.0.0-beta.76`, which
overrides the release image's) and `SIDECAR_IMAGE` at that tag, and no `RUNNER_IMAGE_PI`: the
environment schema's version contract (platform, `SIDECAR_IMAGE`, `RUNNER_IMAGE_PI`) refuses it, and
a script exits before it opens the database. Leave out what the previous image baked and its
`SIDECAR_IMAGE`, and name the release's pair:

```sh
docker run --rm --network container:<postgres container> \
  --env-file <(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' <app container> \
    | grep -vE '^(PATH|BUN_[A-Z_]+|APP_VERSION|GIT_SHA|SIDECAR_IMAGE|SYSTEM_PROXIES)=') \
  -e SIDECAR_IMAGE=ghcr.io/appstrate/appstrate-sidecar:1.0.0-beta.77 \
  -e RUNNER_IMAGE_PI=ghcr.io/appstrate/appstrate-mcp-runner-pi:1.0.0-beta.77 \
  ghcr.io/appstrate/appstrate:1.0.0-beta.77 bun scripts/migration/<script>.ts
```

`SYSTEM_PROXIES` is left out because that container still carries the value it was created with,
whatever step 3 removed from the resource: with it, the `0075` dry run of step 6 would keep naming
the key. `bun packages/db/src/migrate.ts` runs the same way for step 3.

## Release beta.67 — order of operations

`v1.0.0-beta.67` shipped with this order, and production ran it on 2026-10-14 (counts in the Log
below). A deployment upgrading to beta.67 or later from an earlier release follows it once.

The order only; each step's detail, counts and rollback are in its `Detail` section below and in
the root `CHANGELOG.md` (Operators). A database created before the `0000_init.sql` squash must
have run `0018` first: drizzle `0096` drops `org_models_credential_id_model_provider_credentials_id_fk`
by that name, which `0018` gave the constraint, and the migrate fails without it.

The upgrade floor is `v1.0.0-beta.75` with its data scripts run: a deployment older than it upgrades
to beta.75 first, running each release's scripts with the image that shipped them. `0041`, `0043`,
`0045`, `0050`, `0051`, `0059` and `0065` are deleted, at tag `v1.0.0-beta.74`; `0032`, `0033`,
`0036`, `0069` and `0070` are deleted, at tag `v1.0.0-beta.75` (`docs/NO_TRANSITIONAL_CODE.md`, "How to
retire"). Script `0069` runs the one statement of `0051`. Beta.74 refused to boot only until `0059`
and `0065` had run, beta.75 until `0070` had; drizzle `0128` refuses, naming the floor
`v1.0.0-beta.74`, what `0043` and `0065` leave behind, and drizzle `0134` refuses, naming `0070` at
tag `v1.0.0-beta.75`, an OAuth client `0070` has not settled. Their Log rows are the record.

Where each command runs:

- **`examples/self-hosting/`** (compose): the release image carries `scripts/migration/`, so the
  migrate service is `docker compose run --rm migrate` and a `.ts` script is
  `docker compose run --rm --no-deps appstrate bun scripts/migration/<script>.ts` — the dry run,
  `--apply` appended to commit.
- **`deploy/`** (Coolify): never a bare `docker compose` from a checkout of `deploy/`. Its
  `name: appstrate-prod` is inert under Coolify, which names the project after the resource UUID,
  so a bare run creates an empty `appstrate-prod_pgdata`, migrates that, reports success, and the
  scripts never touch the real database. Run the release image in the network namespace of the
  resource's own database container (labelled `com.docker.compose.project=<resource-uuid>` and
  `com.docker.compose.service=appstrate-postgres`), with the stopped application container's
  environment: a script imports `@appstrate/db/client`, which validates the platform's whole
  environment schema, so `DATABASE_URL` alone fails on the missing secrets before connecting. That
  `DATABASE_URL` must name that postgres:
  `docker run --rm --network container:<postgres container> --env-file <(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' <app container>) ghcr.io/appstrate/appstrate:<version> bun scripts/migration/<script>.ts`,
  and `bun packages/db/src/migrate.ts` the same way for the migrations. The release runbook holds
  the exact form. Upgrading from beta.76, that environment needs two changes first: "Release
  beta.77" above.
- **Embedded database** (tier 0, no `DATABASE_URL`): from the platform's directory, with the
  database named, `PGLITE_DATA_DIR=./data/pglite bun scripts/migration/<script>.ts` (the `.env`'s
  value if it sets one), the platform stopped: PGlite opens in one process at a time. With neither
  variable set, `0040` and the window scripts exit 2 rather than open the default directory
  (`lib/database-target.ts`). The platform applies the migrations itself there: start it once, stop it (it stops
  itself while a data script is pending), run steps 3 to 6, start it, then `0040` with the platform
  stopped again.

**Before the deploy, on the running release (read-only):**

1. `0035` — stored manifests a connect or a run will refuse, with its `[scope]` and
   `[default-tools]` advisories. Exits non-zero while a hit remains.
2. `0039` — report of agents declaring integrations; mark `required: true` where a run cannot do
   without one, and publish.

**The window — the app stays stopped from step 1 to step 7:**

1. Stop the app, so the scheduler fires nothing, and `pg_dump` the platform database (`0086`,
   `0087` and `0089` are one-way).
2. Run the migrations alone (above, per deployment): it applies the pending drizzle migrations, `0084` to
   `0096`. `0096` adds or replaces constraints, each validated: a row breaking one fails the migrate (root
   `CHANGELOG.md`, Changed).
3. `0044` (deleted, at tag `v1.0.0-beta.74`) dry run, then `--apply`: `shared_space_ids` copied into
   `integration_connection_shares`. Drizzle `0130`, which drops the column, refuses to apply while a
   connection still holds an entry there, naming the command.
4. `0041` (at tag `v1.0.0-beta.74`): connections widened to org scope.
5. `0043` (at tag `v1.0.0-beta.74`): space-tier auto-provisioned OAuth clients moved to their org.
6. `0045` (at tag `v1.0.0-beta.74`): the connection a member made in a space pinned for the agents
   that bound it there by default. It refuses to run while `0041` or `0043` has work left, and
   lists the enabled schedules left naming no set (`no pin: name the set`): each one is disabled
   at its next fire, so tell their members to name the set.
7. Start the app. A subscription pairing minted before the deploy is regenerated after it (its
   command is valid 5 minutes): it records no owner, and drizzle `0095` reads no owner as the
   organization.

Why steps 4 to 6 run with the app stopped: `0041` and `0043` leave a member who connected an
integration from two spaces owning two connections usable in each, and with no pin a run then
answers `must_choose_connection`. A schedule fire meeting that refusal disables the schedule
(`connection_choice_invalid`), and it stays disabled until a member enables it again. `0045` writes the pins that settle
the choice, so no fire may land between `0041 --apply` and `0045 --apply`.

**After the deploy:**

1. `0040` — one pass: dry run, then `--apply` only if it lists a run. The release stores
   `token_usage` only in the strict shape, so this pass sees every row that will ever need it, and
   until then the read paths project the column through the rule. It exits 1 while a row it lists
   `MALFORMED` remains: that run's `token_usage` reads as `null` and warns on every read until an
   operator rewrites it.

## The split

`packages/db/drizzle/*.sql` describes schema shape, is replayed on every
database at boot forever, and is reviewed as a permanent contract; a script
here fixes data once, on the deployments that need it, and is reviewed as an
operational task. The two legitimate overlaps — a backfill that is the
**precondition** of a `SET NOT NULL` promotion, a `CHECK`, or a
`VALIDATE CONSTRAINT`, and a fold whose source column the same file `DROP`s —
each an `UPDATE` landing on the **same table** (an `INSERT`, a `DELETE` or a `TRUNCATE` is never licenced), are stated in full,
with their limits, in `docs/NO_TRANSITIONAL_CODE.md` §2, which is the
authority; `bun run verify:no-migration-dml` enforces it.

## Writing one

`<NNNN>-<slug>.sql` (or `.ts` when it needs logic beyond SQL). Requirements:

1. **Idempotent** — every `WHERE` is exactly the condition it removes, so a
   second run matches zero rows.
2. **One transaction** — `BEGIN` / `COMMIT`, so a failure leaves nothing half-done.
3. **Fenced** — `SET LOCAL lock_timeout` and `statement_timeout`.
4. **Rehearsed** — `pg_dump` production → throwaway `postgres:16-alpine` →
   apply → verify. Record the row counts in the header. When the script repairs
   a state no reachable database is in — `0004` — say so in the header and mark
   the counts UNMEASURED, so a reader never mistakes a required value for an
   observed one.
5. **Verifiable** — ship the "before" and "after" queries alongside it.
6. **Unattended, when the boot guard waits on it** — a script with an entry in
   `PENDING_DATA_SCRIPTS` is a `.ts` script that, given `--apply`, finishes or exits
   non-zero without input: staging applies it with nobody watching
   (`docs/NO_TRANSITIONAL_CODE.md` §2). A `.sql` entry is never applied there.

## Running one

```sh
# 0. ALWAYS dump first
docker exec <pg> pg_dump -U appstrate -d appstrate --no-owner --no-privileges \
  -Fc -f /tmp/pre.dump

# 1. rehearse against a restored copy, never straight at production
# 2. then, and only then:
docker exec -i <pg> psql -U appstrate -d appstrate -v ON_ERROR_STOP=1 \
  -f - < scripts/migration/<NNNN>-<slug>.sql
```

Exception: `0020` is a dry run unless given `-v apply=on` (see its header).

## Detail — RBAC rollout (drizzle `0056` + `0059`, scripts `0008` + `0009` + `0012` + `0017`)

Run the duplicate-invitation preflight before the migration batch and follow the
schema boundaries below for `0008`, `0012` and `0017`.

One thing to confirm on the rehearsal copy before anything else: every
organization that has chat sessions has a default space, because `0056` promotes
`chat_sessions.space_id` to NOT NULL and folds existing sessions onto that space.

1. **Pre-flight — duplicate pending invitations.** `0056` creates
   `uq_org_invitations_pending`; a pre-existing duplicate pending pair makes that
   `CREATE UNIQUE INDEX` raise 23505, which rolls the whole twelve-migration
   transaction back and fails the deploy. Count the pairs first:

   ```sql
   SELECT count(*) FROM (
     SELECT org_id, email FROM org_invitations
     WHERE status = 'pending' GROUP BY org_id, email HAVING count(*) > 1
   ) d;
   ```

   Non-zero → run `0009-org-invitations-dedupe-pending.sql` before the drizzle batch of the
   runbook, and re-run the query until it prints 0. Measured 2026-09-17: **0**.

2. **Pre-flight — the four `viewer` counts.** `0059` recreates `org_role` without
   `viewer`, and nothing can run between `0056` and it: drizzle applies the whole
   pending batch in one transaction and the row scripts run after it. This query
   is `0059`'s own guard run by hand:

   ```sql
   SELECT
     (SELECT count(*) FROM org_members     WHERE role::text = 'viewer')                        AS members,
     (SELECT count(*) FROM org_invitations WHERE role::text = 'viewer' AND status =  'pending') AS pending,
     (SELECT count(*) FROM org_invitations WHERE role::text = 'viewer' AND status <> 'pending') AS history,
     (SELECT count(*) FROM oauth_clients   WHERE signup_role = 'viewer')                        AS clients;
   ```

   Every comparison is `::text` on purpose, and so is every one inside `0008`,
   `0012` and `0017`. After `0059` the literal `'viewer'` no longer parses as an
   `org_role`, and Postgres casts it BEFORE comparing — so a bare
   `role = 'viewer'` raises `22P02` even against zero rows. `0059`'s own
   "WHY THE COMPARISONS ARE `::text`" section is the authority. This matters
   precisely because the scripts run AFTER the batch that carries `0059`.

   **Four zeros** (measured 2026-09-17) → `0008` and `0012` match nothing. Run
   them anyway, at step 4, as witnesses: their counts discriminate and `0012`
   additionally proves `0008` ran. Do **not** conclude there is nothing to
   repair — see `0017` below.

   **`members`, `pending` or `history` non-zero** → `0008` must READ `viewer` to
   compute the `space_members` rows that preserve those users' reach, and it
   cannot run before `0056` creates that table. That sandwich needs a release
   that carries `0056` without `0059`, which is a FUTURE release nobody has cut:
   since beta.57 the twelve migrations are all unapplied and ship as one
   transaction. On this database the counts are zero and the question is moot;
   read "Why there is no 'two releases' branch" in the runbook before reviving
   it.

   **`clients` non-zero** → a different fault, and no script clears it. `0056`
   section G is what flips `oauth_clients.signup_role`, and it validated a
   narrowed CHECK on its way out, so a surviving `viewer` means `0056` never
   applied here. Check the `drizzle.__drizzle_migrations` watermark — a corrupted
   one makes the migrator report nothing pending (see
   `0004-oauth-resources-watermark-drift.sql`) — before anything else.

3. **`0008-org-viewer-to-guest.sql`** snapshots memberships, pending viewer
   invitations and legacy OAuth viewer signup clients into explicit `viewer`
   grants, preserving any existing explicit role choices. Reruns do not add later
   spaces: a run that commits records itself in `drizzle.migration_scripts`, and
   every later run skips `0008`'s own step 4 (the OAuth signup snapshot)
   outright — naming the OAuth signup clients whose empty snapshot its predicate
   still matches, and which it would otherwise have widened. Re-running that step
   on purpose means deleting the marker row by hand. It aborts if any captured
   membership, invitation or OAuth signup space is missing; inspect the legacy
   OAuth snapshots against the rehearsal's pre-migration client/space inventory.

4. **`0012-org-invitation-history-viewer-to-guest.sql`** takes what `0008`
   deliberately leaves: `0008` restricts itself to `status = 'pending'`
   invitations, because only those owe a `space_assignments` snapshot; `0012`
   maps the accepted, expired and cancelled ones — pure history — to `guest`,
   which `0059` needs since it cannot cast them.

5. **`0017-restore-handmoved-viewers.sql`** is the one with work to do here, and
   it is invisible to the query in point 2. On 2026-09-09 the two `viewer`
   members this database held were moved off the value **by hand**, to `member`,
   because `guest` did not exist in the type yet — `0056` section A is what adds
   it, and `0056` has never applied on production. `member` is strictly wider
   than what they had: with `spaces.default_role = 'operator'` it is write access
   in every open space of their organization, from the first boot of the new
   build. `0008` cannot catch it — it selects `WHERE role::text = 'viewer'`,
   which is now the empty set — so it runs green over those two rows and leaves
   them as they are.

   `0017` gives them the shape `0008` would have: one `space_members` row with
   `preset_role = 'viewer'` per TEAM space of their organization, then `member` →
   `guest`, and only while the row still reads `member`, so a decision taken
   since 2026-09-09 is left alone and named rather than overwritten. The two
   pairs are literals in the file; its header carries the standalone re-check and
   the rollback.

   This is the general rule, not a one-off: **moving rows off `viewer` by hand is
   a supported way to collapse the two-release sandwich, and it always owes a
   restore.** `guest` reaches nothing without an explicit `space_members` row,
   which is exactly what `0008` writes for a real `viewer` and what `0017` writes
   for a hand-moved one. The restore belongs in the same window as the rest, not
   in a follow-up.

## Detail — OAuth-provider 1.7.3 rollout (drizzle `0057`, script `0011`)

Record the affected clients before deploying the new image, then run `0011` after `0057`.

1. **Pre-flight, before the 1.7.3 image is deployed.** 1.7.3 reads a stored
   NULL `token_endpoint_auth_method` as `client_secret_basic` and then refuses
   every other method, so a client that authenticates by putting its secret in
   the POST body is answered `invalid_client` the moment the new code serves —
   before `0057` runs, not because of it, since migrations apply at boot under
   that same image. `0057` is why the count cannot wait: its fold writes
   `client_secret_basic` into exactly these rows, and a written value is
   indistinguishable from a registered one, so afterwards nothing enumerates
   them. Run this while the old image is still up and **keep the rows**, not
   just the count:

   ```sql
   SELECT id, client_id, "public", created_at
   FROM oauth_clients
   WHERE token_endpoint_auth_method IS NULL
   ORDER BY created_at;
   ```

   No `public` predicate: the column is nullable and the runtime default is read
   from the method alone, so a row with `public` NULL breaks exactly like a
   `public = false` one. It is also the single case the fold skips
   (`… AND "public" IS NOT NULL`), which is why a count written against the
   fold's own predicate misses it. Save the result with the release's rehearsal
   notes; `0057` drops `public`, so nothing reconstructs the list.

   Any row → decide per client before that image ships: store
   `client_secret_post` by hand, or tell the owner to move to
   `client_secret_basic`. The fail direction is safe either way — a NULL
   resolves to `client_secret_basic`, never to `none`, so no confidential client
   is downgraded to a public one.

2. **`0057_oauth_provider_1_7_3.sql`** is part of the twelve-migration batch
   (the release's one drizzle batch), not a batch of its own. Its section D drops
   `oauth_clients.public` and `type`; an older build still serving inserts
   clients with those columns and fails 42703, so roll forward rather than
   leaving both builds live.

3. **`0011-oauth-clients-self-service-fold.sql`.** `0057` adds
   `oauth_clients.self_service` as `false` everywhere; this sets it from the
   `metadata` JSON key `selfService`. Until it runs, every self-registered
   client reads as operator-provisioned and `/oauth2/token` does not confine its
   tokens to one protected resource.

4. Check the script's `to_fold_after` prints 0 and `self_service_after` grew by
   `to_fold_before`. A non-zero `unparseable_metadata` is a manual read of those
   rows, not a failure.

## Detail — Personal spaces & sharing rollout (drizzle `0063` … `0067`, scripts `0014` + `0016` + `0015`)

Run `0014` after `0067`, then `0016`. Schedule the optional `0015` outside the maintenance window.

`0016` is second because it reads what `0014` writes. It gives every
`space_packages` row that sits outside its package's home the `package_shares`
row that now places it there: from this release on, a package is readable from a
space through its HOME or through a share and through nothing else, so a row
left without one vanishes from the space that runs it — invisible on every page,
refused by the run doors and by the scheduler tick — until somebody holding
`share` authority offers it again.

`0016` repairs what INHERITED data left, and that is the whole of its job: **the
new code manufactures no such rows.** The two paths that rewrite a package's home
— `PUT /api/packages/{scope}/{name}/home` and the personal-space offboarding sweeper
— both write the offers that keep every other space placed, from one shared
function and inside their own transaction. So this script runs once, in this
window, and nothing accumulates behind it: a second run inserts nothing, and a
`without_share_after` that drifts off 0 after the deploy is a bug, not a backlog.

Read the header of each file too — it is the authority on what that file touches.

### 1. Rehearse

Take the release's pre-flight dump, restore it into a throwaway
`postgres:16-alpine` and run the whole drizzle batch and every operator script
of the release against it, not just these three
files. Record the counts; production volume is UNMEASURED for all three scripts
until this is done.

Synthetic rehearsal (2026-09-11): `apps/api/test/integration/db/personal-spaces-backfill.test.ts` executes all three files unchanged on PGlite and PostgreSQL 16. The home fixture covers one installation, multiple installations, no installation, an operator move and replay; the share fixture covers an installation outside its home, one inside it, a system package, a cross-tenant stray row, the ordering guard that makes `0016` abort when `0014` has not run, and replay; the personal-space fixture covers live membership, an orphan and replay. These tests validate behavior, not production volume or lock duration.

### 2. Pre-flight — which packages `0014` has to guess about

`0063` adds `packages.home_space_id` NULL on every row, and `0067` adds the CHECK
`packages_org_package_has_home` as `NOT VALID`: from the moment it applies, every
WRITE has to give an organization package a home, while the rows already in the
table still have none. Between the migrations and `0014` no organization package
has a home, so every non-owner author and **every API key** is locked out of its
own packages — which is why the runbook stops traffic at its step 2 and does not
start it again until `0014` and `0016` have both run. `0014` then picks a home per
package: one installation → that space, several → the OLDEST `installed_at`,
none → the organization's DEFAULT space (`spaces.is_default`). Its last statement
validates the constraint.

A package nobody installed therefore lands on the default space rather than
staying homeless. That is the rule, not a fallback: a package of the organization
that belongs to no team is the organization's, and the default space is where the
organization's own packages live. Owners and admins reached it already; a builder
of the default space gains the write, which is what a default space is for.

Only the "several" case is a guess. Count them on the replica (`ssh appstrate`).
The column does not exist yet there, so these run WITHOUT `0014`'s own "has no
home yet" clause — before the migration every row qualifies:

```sql
SELECT
  count(*)                               AS org_packages,
  count(*) FILTER (WHERE i.installs = 1) AS exactly_one_install,
  count(*) FILTER (WHERE i.installs > 1) AS several_installs,
  count(*) FILTER (WHERE i.installs = 0) AS installed_nowhere
FROM packages p
JOIN LATERAL (
  SELECT count(*) AS installs
  FROM space_packages sp
  JOIN spaces s ON s.id = sp.space_id
  WHERE sp.package_id = p.id AND s.org_id = p.org_id
) i ON true
WHERE p.org_id IS NOT NULL AND p.ephemeral = false;
```

`several_installs` non-zero → list them and review each with its author, because
"the first space to install it" is a good guess and not a fact:

```sql
SELECT
  p.id     AS package_id,
  p.org_id,
  count(*) AS installations,
  (array_agg(sp.space_id ORDER BY sp.installed_at, sp.space_id))[1] AS chosen_space_id,
  min(sp.installed_at)                                              AS chosen_installed_at
FROM packages p
JOIN space_packages sp ON sp.package_id = p.id
JOIN spaces s ON s.id = sp.space_id AND s.org_id = p.org_id
WHERE p.org_id IS NOT NULL AND p.ephemeral = false
GROUP BY p.id, p.org_id
HAVING count(*) > 1
ORDER BY p.id;
```

`0014` prints this same list before its `UPDATE`: review it and `ROLLBACK`
instead of `COMMIT` if a row looks wrong. Whatever it picks stays correctable
afterwards with `PUT /api/packages/{scope}/{name}/home {"home_space_id": …}` —
the id is REQUIRED and shape-checked (`spc_` + UUID), `null` is a 400, and a
PERSONAL space as destination is a `409 home_move_into_personal_space`. There is
no `PATCH` on that path: the package itself is read and written at
`/api/packages/{type}/{scope}/{name}`, and `home` is an act hanging off the
untyped one.

`0014` prints a SECOND review block right after it — the organizations that own
a package and have **no default space**. It must be empty. The third case has
nowhere to put those rows, so the closing `VALIDATE CONSTRAINT` would abort the
whole transaction; the fix is an operator's, not the script's: give the
organization a default space (`spaces.is_default`) and re-run. Every
organization the platform provisioned has one, so a non-empty block means a
hand-made org. Count it on the replica the same way:

```sql
SELECT p.org_id, count(*) AS homeless_packages
FROM packages p
WHERE p.org_id IS NOT NULL
  AND p.ephemeral = false
  AND NOT EXISTS (
    SELECT 1 FROM spaces s WHERE s.org_id = p.org_id AND s.is_default
  )
GROUP BY p.org_id
ORDER BY p.org_id;
```

### 3. Pre-flight — what the two `RESTRICT`s make undeletable

`0063` and `0064` each add an `ON DELETE RESTRICT` edge, and both are deliberate
refusals rather than cascades. Know what they will refuse:

- **`packages.home_space_id → spaces.id`.** After `0014`, a space that homes a
  package cannot be deleted: the API answers `409 space_homes_packages` and
  names the packages, and a hand-written `DELETE FROM spaces` raises `23503`.
  Move them first (`PUT /api/packages/{scope}/{name}/home`). Any automation of
  yours that deletes spaces has to move homes first from now on. Note that
  `0014` homes every package installed nowhere on the organization's DEFAULT
  space, so that space appears in the list below for every organization that had
  one such package — which changes nothing operationally, since
  `DELETE /api/spaces/{id}` already refuses a default space outright. What will become undeletable, run AFTER `0014`:

  ```sql
  SELECT home_space_id AS space_id, count(*) AS homed_packages
  FROM packages
  WHERE home_space_id IS NOT NULL
  GROUP BY home_space_id
  ORDER BY homed_packages DESC;
  ```

- **`spaces.owner_user_id → user.id`.** A user who owns a personal space cannot
  be deleted. This codebase has no user hard-delete path (`grep -rn deleteUser`
  finds none), so nothing regresses; an operator's ad-hoc `DELETE FROM "user"`
  raises `23503` until that member's personal space is swept
  (`POST /api/spaces/{id}/sweep-now`, orphaned spaces only).

`0065` adds no such edge — `package_shares` cascades on both halves.

### 4. Pre-flight — how many spaces `0015` would create

Only if you intend to run `0015`, which comes after the release is deployed
and validated, never inside the window. It inserts ONE `spaces` row per
membership:

```sql
SELECT count(*) AS members, count(DISTINCT org_id) AS orgs FROM org_members;
```

The billing module counts spaces for nothing today, so there is no quota to
breach; the number matters to a self-hosted operator who has imposed a per-space
ceiling of their own. Skipping `0015` entirely is a supported choice.

### 5. What `0014` and `0016` print — inside the window, after the drizzle batch

Both run with the platform stopped, `0014` first, for the reason in step 2:
nothing may serve traffic while `home_space_id` exists unbackfilled, and nothing
may serve traffic while installations outside their home have no share placing
them. The four other scripts that share the window are listed under **Release
beta.58** above — there is no separate stop-migrate-start here, and the drizzle
batch this pair follows is the release's whole pending set, not `0063`–`0067`.

`0014` prints `no_home_before` split four ways, the ambiguous list, and
`no_home_after` — **which must be 0**: every organization package now has a home,
the ones installed nowhere included, since those went to the default space. Its
last statement is
`ALTER TABLE packages VALIDATE CONSTRAINT packages_org_package_has_home`, which
turns `0067`'s `NOT VALID` into a checked invariant; it raises `23514` instead of
committing if a row was missed, and on a fresh database it has nothing to walk
and is a healthy no-op. That statement runs under `SET LOCAL statement_timeout =
0` — it is a full scan of `packages` on an unmeasured table, and the file's 60s
ceiling would have aborted the whole transaction, backfill included, on a
timeout error that names no statement. Both halves stay replayable as they are.
The order is unchanged: migrations, then `0014`, then `0016`.

`0016` prints `installed_outside_home_before` and `without_share_before`, then
`without_share_after` — **which must be 0**. The order is load-bearing: it
compares each installation against `packages.home_space_id`, and against a NULL
home that comparison is NULL, so a run before `0014` would match nothing, write
nothing, and print `0` twice — green, and useless. It therefore opens with a
guard that counts the organization packages still without a home and raises
`0016 requires 0014 first` rather than let that happen. Both files are
idempotent; a second run of either inserts nothing.

### 6. Validate lot 0 — the home rule and the placement rule

- A builder who holds `<type>:write` in a package's home edits it while browsing
  a space where they only read.
- A builder of space B who holds no `<type>:share` in space A cannot activate
  A's package in B: **403** when they can otherwise read it, **404** when they
  cannot. An organization admin activates that same package in B and the
  `package_shares` row appears with it, written in the same transaction.
- Activating a package that is already active answers **200**, not a conflict,
  and `DELETE /api/spaces/{id}/packages/{scope}/{name}` answers **204** and
  leaves the row: read `model_id` back after a deactivate/reactivate round trip
  and it is the one the space chose. The status reports what the CALL did, so
  switching a package back ON after a deactivation answers **201**.
- `DELETE` on an offer nobody has activated answers **404** and leaves it a
  pending offer: the library still shows the row as **Proposé**, not as
  switched off.
- A package id the caller cannot reach — one homed in another member's personal
  space — answers the SAME 404 body as an id that does not exist, on all three
  doors (`POST`, `PUT`, `DELETE`). Compare the two responses field by field;
  they must be identical. `POST /api/runs/remote` answers the same way for a
  package no placement holds in the calling space, and answers
  `package_not_active_in_space` only for one the space holds and has switched
  off — compare those two bodies field by field as well.
- **Every organization package has a home**, the system and ephemeral rows
  apart — the invariant `0067` enforces and `0014` validated:

  ```sql
  SELECT count(*) AS packages_without_home
  FROM packages
  WHERE org_id IS NOT NULL AND NOT ephemeral AND home_space_id IS NULL;
  ```

  It must print **0**, and it cannot become anything else afterwards: a write
  that tried raises `23514`. A non-zero here means `0014` did not run or did not
  commit — go back to step 5 rather than patching rows by hand.

  **This count is THE signal, not `pg_constraint.convalidated`.** That flag says
  only whether somebody ran a `VALIDATE`: a freshly installed deployment has
  never run `0014`, so it reads `false` there for ever while the constraint
  governs every write exactly as it does on a migrated one. Reading it across a
  fleet compares installation histories, not states.

- A SYSTEM package can be switched off in a space and stays off: `DELETE`
  answers 204 and writes the row, the space's library reads the row as
  **Désactivé**, `GET /api/agents` stops listing it, and the next `POST`
  switches it back on.
- An integration is activated through the same pair of doors as every other
  type, and `PUT /api/spaces/{id}/packages/{scope}/{name}` accepts `modelId`,
  `proxyId` and `generationConfig` and nothing else — any other field is a 400.
- Every package a team space was running before the deploy is still listed
  there — that is `0016`'s whole job, and `without_share_after = 0` is its
  machine-checkable half.
- No caller sees "requires permission in every space where it is installed"
  (`grep` for it; the message is gone).
- `DELETE /api/spaces/{id}` on a space that homes a package answers
  `409 space_homes_packages` and lists their ids.
- An API key can write a package again — the one whose home is its own space. A
  builder of the default space, AND an API key pinned to the default space
  carrying `<type>:write`, both write the packages homed at the default: that is
  what the default space is for, and it is the population the previous rule
  excluded by name.

### 7. Validate lot 1 — personal spaces

- `GET /api/spaces` for a member lists `personal: true` for exactly one space,
  and the org switcher pins it above the team spaces.
- An organization admin gets **404** on that space's detail, its members list,
  `PATCH`, `DELETE` and `convert-to-team` — not a 403, not a 409.
- `POST /api/api-keys` in a personal space answers
  `409 personal_space_takes_no_keys`; `POST /api/end-users` answers
  `409 personal_space_takes_no_end_users`.
- Removing a member stamps `spaces.orphaned_at` and the organization's Spaces
  page lists the orphan with **Convert** / **Sweep now**.
- **Sweep now** on an orphaned space that homes a package a TEAM space is
  running re-homes it to the organization's **default space** and
  **writes the offer that keeps that team space placed**: `GET …/shares`
  lists the team space with no author, the team's index, detail, run and
  schedules keep working, and re-running `0016`'s own `without_share_after`
  query (the `-- VERIFY (after)` block at the foot of the file) still prints
  **0**. The default space gets no offer — it is the home now — and the package,
  its draft included, becomes readable there, which is what "a package of the
  organization that belongs to no team" means. A package the orphaned space
  homed that NO other space was PLACED for — no offer and no installation — is
  deleted; an outstanding offer SAVES it, because a space that was shown the
  package can see it and the package was therefore never private.
- A package shared with a member shows up on THEIR space's library page as a
  placement with `via: "shared"` and `state: "none"` — a **Proposé** row with its
  own switch — and `POST /api/spaces/{personal}/packages` activates it with no
  activation grant at all: ownership is the authorization. Both library shapes
  answer with `placements` and nothing beside it.
- A `viewer` in a space where an agent is placed but switched OFF cannot run it.
  `GET /api/agents` does not list it — an index is the ACTIVE set — while
  **Packages de cet espace** shows it as **Désactivé** with its switch, and the
  THREE execution doors — `POST /api/agents/{scope}/{name}/run` (a rerun is the
  same route), `POST …/schedules` and `GET …/bundle` — answer
  **404 `agent_not_active_in_space`**, naming the space and
  `POST /api/spaces/{id}/packages`.
- That same agent READS normally, which is what makes it repairable. Its detail
  answers **200** with `active: false`, and so do `GET …/model`, `/proxy`,
  `/persistence`, `/runs`, `/schedules` and the writes beside them. Open it in
  the SPA from the library row (or from its URL directly): the page opens
  without an error, carries the one-line **Désactivé dans cet espace** banner
  with an **Activer** button, and one click reopens the three doors. An offer
  nobody has taken up reads **Proposé** on that same library page and appears on
  no index. `GET …/connection-readiness` answers **200**
  too, with `blocks_run: true` and an `errors[0]` whose `field` is `agent` and
  whose `code` is `agent_not_active` — a 404 there would blank the panel that
  explains the refusal.
- **The index lists what the space can LAUNCH; the library lists what is
  PLACED.** Switch an agent off and it leaves the **Agents** page and the run
  and schedule pickers on the spot, and stays on **Packages de cet espace**;
  switch it back on there and it returns to the index. The **Intégrations** page
  has no Actives / Toutes tabs — the library is the other half — and an empty
  index names the library rather than pretending the space holds nothing.
- `appstrate code sync` writes only the skills a space has ACTIVE. Switch a
  skill off in a space, sync again, and its directory disappears from the target;
  switch it back on and the next sync restores it.
- A SCHEDULE on a switched-off agent creates a **visible failed run** naming the
  switch, and the schedule stays **armed** (`enabled = true`, `next_run_at` set)
  — switching the agent back on lets the next tick run it, with nothing to
  re-enable by hand.
- A `viewer` or an `operator` launching with `version=draft` gets
  **403 `draft_not_writable`**; the same person with the selector omitted runs
  the latest published version, and gets **404 `no_published_version`** when the
  agent has none. Publishing a new version changes what every recipient runs on
  their next launch, with nothing to accept again.

### 8. Run `0015` — later, and only if you want to

Runbook step 7, after its step 6 passes — never inside the window. Nothing is
degraded while it has not run: every membership
door creates the space, and `GET /api/spaces` repairs the caller's own. What it
buys is the members who will not log in soon — their space exists before someone
shares a package to them. Idempotent; a second run inserts zero rows and
`missing_personal_space_after` must print 0.

### Validate package homes before schema migration `0068`

On an existing installation upgrading across `0067`, run `0014` and check
its counts before applying `0068_packages_org_home_validate.sql`. The latter
validates `packages_org_package_has_home` and fails with SQLSTATE `23514` if
an organization package covered by the constraint still lacks a home. On a fresh
database the schema migrations can run together.

### Rollback — what is actually reversible

Per file, and they do not agree:

| File   | Before its script                                                                                                                                                                                   | After its script                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0063` | Safe. An older build never reads the column.                                                                                                                                                        | Serviceable — the old build still ignores the column — but `DELETE FROM spaces` now raises `23503` on a space that homes a package, and the old build has no route that clears a home. Clearing the homes means dropping `0067`'s CHECK first — `ALTER TABLE packages DROP CONSTRAINT packages_org_package_has_home;` then `UPDATE packages SET home_space_id = NULL`, in that order and before any space deletion. The reverse order raises `23514`. |
| `0064` | **Already one-way.**                                                                                                                                                                                | Same. `0015` changes only HOW MANY personal spaces exist, never whether any do.                                                                                                                                                                                                                                                                                                                                                                       |
| `0065` | Safe.                                                                                                                                                                                               | Safe — no script. An older build never reads `package_shares`; the rows left behind are inert.                                                                                                                                                                                                                                                                                                                                                        |
| `0066` | **One-way.**                                                                                                                                                                                        | Same. It DROPs `space_packages.version_id`, which a previous build reads at launch, on the detail page and in the export, and writes through the space-package configuration route. Whatever the column held is discarded with it. Restore the coordinated backup, or roll forward.                                                                                                                                                                   |
| `0067` | **Roll it back with the build.** The CHECK governs every write from the moment it applies, and an older build still creates organization packages with no home — each such `INSERT` raises `23514`. | Same. `ALTER TABLE packages DROP CONSTRAINT packages_org_package_has_home;` is the whole rollback and rewrites no row; `0014`'s `VALIDATE CONSTRAINT` leaves nothing else behind.                                                                                                                                                                                                                                                                     |
| `0016` | n/a — it is a script, not a migration.                                                                                                                                                              | Additive and inert for an older build: the extra `package_shares` rows are invisible to a build from before `0065` and read as ordinary offers by any build after it. Leaving them in place costs nothing, so there is nothing to undo.                                                                                                                                                                                                               |

`0064` is one-way from the **first boot of the new build**, not from `0015`:
`provisionMember` creates a personal space at every membership door and
`GET /api/spaces` repairs the caller's own, so they exist from the first request
served. An older build's `resolveSpaceRole` does not read `owner_user_id` — it
reads such a space as an ordinary `private` one and hands every organization
owner and admin `admin` in it, which is the one thing §3.6 refuses — and its
`PATCH /api/spaces/{id}` can set `visibility`, which the CHECK
`spaces_personal_is_private` then refuses at the database as a 500. There is no
route that undoes it either: a LIVE personal space is convertible by nobody, by
design. A rollback therefore means an operator turning every one of them into a
team space by hand (`UPDATE spaces SET owner_user_id = NULL, orphaned_at = NULL
WHERE owner_user_id IS NOT NULL`) and accepting that what members kept private
becomes readable by the organization's admins. Restore the coordinated backup
instead where one exists, and prefer rolling forward.

## Detail — Duplicate model bindings (script `0013`, drizzle `0062`)

**Not a runbook.** The count below belongs to the release's pre-flight; `0013`,
if it is needed at all, runs with the platform stopped and before the batch.

1. **Pre-flight, before any drizzle migration.** `0062` creates
   `uq_org_models_unaliased_binding`, so a database holding two un-aliased
   `org_models` rows for the same `(org_id, credential_id, model_id)` cannot take the batch —
   the `CREATE UNIQUE INDEX` raises 23505 and rolls every pending migration in
   the release back. Count them:

   ```sql
   SELECT count(*) FROM (
     SELECT org_id, credential_id, model_id
     FROM org_models
     WHERE aliased = false
     GROUP BY org_id, credential_id, model_id
     HAVING count(*) > 1
   ) d;
   ```

   Zero → nothing to do; go straight to the drizzle batch.

2. Non-zero → run `0013-org-models-dedupe-bindings.sql` with the platform
   stopped, BEFORE the drizzle batch. It keeps the oldest row of each binding, repoints
   `organizations.default_model_id`, `space_packages.model_id`,
   `package_schedules.model_id_override` and `llm_usage.model` at it, then
   deletes the younger copies — in one transaction, so no pointer is ever left
   naming a deleted row. Repointing the ledger is what re-consolidates the
   per-model spend the duplicates were splitting; the billing module settles
   by serial id and never reads that column, so nothing about billing state
   moves.

3. Check `duplicate_bindings_after` prints 0 and all four `dangling_*` counts
   print 0, then go on to the drizzle batch, which applies every pending migration
   in one transaction, `0062` among them.

4. From this release on, `POST /api/models` answers `409 model_already_added`
   (carrying `existing_model_id`) instead of minting a second row, and
   `PUT /api/models/{id}` answers the same when an edit would repoint a row onto
   a binding another row holds.

## Detail — Credentials of departed members (script `0019`)

**Not a runbook.** From the leave-organization release on, every exit — a
removal or a leave — revokes, in its own transaction (`removeMemberInTx`), the
member's API keys in the organization and the OAuth tokens that grant only that
organization. `0019` repairs the members who left BEFORE it: their credentials
were inert only because every reader joins `org_members`, and they revived the
moment the person was re-invited.

What it revokes — `revoked_at` / `revoked` = now(), only where NULL, for a user
who is no longer a member of the organization concerned:

- `api_keys` whose creator has no `org_members` row in the key's organization
  (a key whose creator was deleted, `created_by` NULL, is left alone);
- `oauth_refresh_tokens` / `oauth_access_tokens` of an org-level client
  (`oauth_clients.level = 'org'`) of that organization;
- the same tables' rows whose `resources` holds the organization's MCP resource
  URI, `<APP_URL>/api/mcp/o/<org_id>` — so `APP_URL` is passed as the psql
  variable `app_url`, exactly as the platform runs with it (the script refuses
  anything that is not `scheme://host[:port]`).

Only opaque tokens are rows: a JWT access token is not stored and stays valid
until its TTL, the per-request membership check being what stops it.

Run it once, after the release is deployed; the header carries the invocation
and a read-only pre-flight query that counts exactly what the script captures.
The three predicates are stated once, as temporary views: the script prints
their counts before the writes, then re-runs them against the tables after the
writes and aborts if any departed member still holds an unrevoked credential —
a check on the end state, not on its own capture. Idempotent without a marker:
the predicate is the condition the write removes. Not harmless to skip: those
credentials authenticate again on a re-invite, and a refresh through an
`allowSignup` org client re-provisions the membership on its own.

Since #2325 the platform ends OAuth tokens by deleting them rather than setting `revoked` (a marked token
presented again makes Better Auth delete the whole (client, user) grant), so the marks `0019` and the
previous release wrote are cleaned up by `0056`.

## Detail — Custom space roles that act without reading (script `0020`)

**Not a runbook.** `0020` appends to each custom space role (`space_roles`) the
read every permission it holds requires under #1513 (`schedules:write` →
`schedules:read`), nothing removed. Run it once BEFORE deploying the enforcing
image; its dry run, re-run after that deploy, must list 0 rows. Details — the
rule, the dated catalog snapshot, dry run/apply, rollback — in the file header.

## Detail — Space-assignment key casing (script `0021`)

**Not a runbook.** `SpaceAssignment` spells its space id `spaceId`; `0021`
renames the stored `space_id` keys. Run it inside the deploy window — each build
reads only its own spelling. Details in the file header.

## Detail — Retired API-key format (script `0022`)

**Not a runbook.** API keys are `apst_` + 30 base62 characters + a base62
CRC32; `ask_` keys stop working and cannot be converted. `0022` revokes (never
deletes) the unrevoked `ask_` keys. Run it once, after the deploy. Details in
the file header.

## Detail — Integration JSONPaths the release refuses (script `0023`)

**Not a runbook, and it writes nothing.** Manifest JSONPaths are now strict,
also on every READ of a stored manifest. `0023` parses every integration draft
and published version with the real `integrationManifestSchema` and prints
each refused path. Run it BEFORE the deploy; it exits non-zero while any
remains. Fix a draft by editing it; publish a fixed version for a published one.

## Detail — Runner egress allowlist (script `0024`)

**Not a runbook, and it writes nothing.** #1458 renders a local runner's egress
from its connection's `authorized_uris`, and `@appstrate/ssh` 1.0.1 now grants
`ssh://{$credential.host}:{$credential.port}`. `0024` prints the `@appstrate/ssh`
connections whose bag renders no egress (ids only, never a value) and exits
non-zero on any. Expected 0 — the provisioner has always written `port`, and no
other door creates that connection — so a hit means a rewrite is owed before the
deploy. Run it BEFORE the deploy.

It then prints, informational only (no effect on the exit code), the blast
radius to review: every `source.kind: "local"` integration outside
`@appstrate/*`, per draft/published version, with each auth's
`authorized_uris` / `allow_all_uris` (all its runner will reach) and its
connection count.

## Detail — Generation-settings key casing (script `0025`)

**Not a runbook.** `ModelGenerationSettings` spells its reasoning effort
`reasoning_level`; `0025` renames the stored `reasoningLevel` keys in the four
jsonb columns that hold one. Run it inside the deploy window — each build parses
its own spelling strictly, so a row left in the other one makes that agent's
launches answer 500. Details in the file header.

`0025`–`0028` are one-way against the image: after them, the previous build
reads the new spelling as unknown (launches 500, unread counts empty, branding
defaulted). Roll forward, or restore the pre-window snapshot — there is no
inverse script.

## Detail — Identity-claim key casing (script `0026`)

**Not a runbook.** Identity-claim keys are snake_case (`account_id`,
`avatar_url`, `team_name`, …) and `extractIdentity` keys the account on
`account_id` only. `0026` rewrites every top-level key of
`integration_connections.identity_claims` that the write-path rule refuses
(`findNonSnakeCaseIdentityClaimKeys`) into snake_case, generically, and aborts
naming any key the conversion cannot make conform. Run it once, after the
deploy. Details in the file header.

## Detail — Notification payload key casing (script `0027`)

**Not a runbook.** `notifications.payload` is returned verbatim by
`GET /api/notifications`, and `packageId` / `runId` are universal names
(CASING_CONVENTIONS 4b). `0027` renames the stored `package_id` / `run_id`
keys, and `agent_id` — the run's package — to `packageId`; an existing
camelCase key wins. Run it inside the deploy window — each build reads only
its own spelling. Details in the file header.

## Detail — Space branding key casing (script `0028`)

**Not a runbook.** `spaces.settings` is returned verbatim by the spaces routes,
so `settings.branding` is spelled snake_case (`logo_url`, `primary_color`,
`accent_color`, `support_email`, `from_name`). `0028` renames the stored
camelCase keys. Run it inside the deploy window — the OIDC resolver's strict
schema rejects the other spelling. Details in the file header.

## Detail — Identity-claim keys the release no longer reads (script `0029`)

**Not a runbook, and it writes nothing.** `extractIdentity` keys a connection
on the `account_id` identity claim only. `0029` checks every org integration
draft and `latest` published version with `findNonSnakeCaseIdentityClaimKeys`
and prints each camelCase key (`accountId`, …). Run it BEFORE the deploy; it
exits non-zero while any remains — an unfixed one keys new connects on the
email / `sub` fallback, and reconnecting a connection made before the deploy
fails 409 `identity_mismatch`. Fix a draft by editing it; publish a fixed
version for a published one. Details in the file header.

## Detail — Models Pi's registry does not offer (script `0030`)

From #1549 a named provider's offer is exactly Pi's records of its Pi provider
on its API shape; the gateways (`openai-compatible`, `anthropic-compatible`) and
OpenRouter's live search still take any id. `0030` deletes every `org_models`
row of a named provider whose `model_id` is outside that offer. An org default
naming one moves to a surviving enabled row of the same credential (the
provider's first featured model present, else the oldest), else to NULL — each
such org is printed, since it then falls to the system default (platform-billed
when that model is). A space pin or schedule override naming one goes to NULL
(the org default). A row of a provider the loaded `MODULES` does not register
is left alone and listed — run it with the production `MODULES`. Expected on
production (measured read-only 2026-09-24): 6 deletions — codex `gpt-5.4`,
`gpt-5.4-mini`, `gpt-5.4-nano`, deepseek `deepseek-chat`, `deepseek-reasoner`,
`deepseek-v4-flash`. Rules: the file header.

It runs **inside the deploy window** (the scheduler reloads a schedule's model
override from the table only at boot), from the release checkout with the
platform env loaded (`DATABASE_URL`, `MODULES`, `SYSTEM_PROVIDER_KEYS`); it
needs no running service.

1. **Before the window**, `bun run verify:system-models` with the platform env
   loaded must print `0` — the new image refuses to boot on a
   `SYSTEM_PROVIDER_KEYS` model outside the offer, and `--apply` refuses to run.
   Production declares `deepseek` / `deepseek-v4-flash` (entry id `sys-flash`,
   aliased, the default): change its `modelId` to `deepseek-flash`, keeping the
   `id` so the pointers naming it survive (an entry without one derives it as
   `<key id>:<modelId>` — set it to the old derived value). Confirm DeepSeek
   serves `deepseek-flash` with the production key (release runbook).
2. With the platform stopped, dry run:
   `set -a && . ./.env && set +a && bun scripts/migration/0030-pi-catalog-org-models.ts`.
   Check the deletions against the expectation above, and read the orgs set to
   NULL and the `left alone` list.
3. `--apply`, from a directory you keep: it writes `0030-backup-<timestamp>.json`
   there (path printed) — the deleted rows in full and every pointer changed,
   before and after — then commits. One transaction; every write is guarded on
   the value read, and an after-check aborts unless nothing is left. A failure
   after the backup is written names that file as not committed.
4. Start the new image.

## Detail — Retired `google-ai` model provider (script `0031`)

**Not a runbook.** The release drops the `google-ai` provider and the
`google-generative-ai` shape; at runtime a model bound to a surviving credential
of it is refused (409 `model_provider_unregistered`). `0031` deletes those
credentials and their `org_models`, and NULLs the three pointers that name one
first — an org default, space pin or schedule override that named one silently
falls back to the next model in line. It lists every row it deletes or
re-points, with the value it held, before writing: that psql output is the only
record, keep it. Run it inside the deploy window, before the new image boots.
Details in the file header.

## Detail — Connection sets (script `0032`, deleted, at tag `v1.0.0-beta.75`; drizzle `0077`)

**Not a runbook.** The release turns every pinned, overridden and resolved
connection into a SET and makes a label unique per (space, integration). Two
scripts run before its drizzle batch, in this order, with the app container
stopped (`docker stop`), not a Coolify stop — that takes the whole compose down,
Postgres included, and prunes the images:

1. stop, THEN `pg_dump` — the only rollback, so no write may follow it;
2. `0033 --apply` (next section), which prints the `0032` command on commit;
3. `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v ran_0033=1 -f scripts/migration/0032-connection-sets.sql`
   — without `-v ran_0033=1` the file refuses before its transaction opens;
4. deploy (`0077` applies at boot), reopen.

Five sections in one transaction (rules: the file header): (1) SHAPE —
`runs.connection_overrides` / `resolved_connections` and
`package_schedules.connection_overrides` become sets (a string override or an
object snapshot becomes one element; any other value raises first); (2)
OUTRANKED — a schedule override key an admin pin, else the enforced org default,
outranks is dropped (ignored before, `override_outranked` at every fire now),
emptied → NULL, `enabled` kept; (3) FREEZE — the old fallback's implicit shared
picks, from 30 days of runs and each enabled schedule's latest resolved run,
become member pins (end-users are not covered — a standalone query in the file
lists them); (4) NORMALIZE — labels only as far as `connectionLabelProblem`
and `CONNECTION_LABEL_MAX` require, else verbatim; (5) DEDUPE — `<base> (n)`, ≤ 80 UTF-16 units. It needs
psql (`\if`), PostgreSQL 16+ (its `0x…` integer literals) and a UTF8 database
(NORMALIZE reads code points with `ascii()`; it refuses another encoding).
Skipped, `0077`'s first statement refuses a scalar snapshot or override value or
a label held twice, rolling the batch back and naming both scripts; a skipped
drop, freeze or normalization it cannot detect.

`0032` belongs to the beta.65 schema (before `0077`): it writes the scalar `connection_id` that
`0077` drops and `integration_pins.created_by`, which drizzle `0089` drops, and reads
`integration_org_defaults`, which drizzle `0132` renames. It cannot run on a later schema; its code
is at tag `v1.0.0-beta.75`.

## Detail — Connections shared by owners who lost their space (script `0033`, deleted, at tag `v1.0.0-beta.75`)

**Not a runbook**; its place in the window is in the section above. It runs
before `0032` because `0032` freezes a colleague's still-shared connection as a
member pin: run after it, `0033` would unshare connections just frozen, and
those members would fail on pins they never set. It unshares every user-owned
shared connection whose owner no longer reaches its space, with
`unshareConnectionsOfOwnersWithoutAccess` — the predicate the release applies at
every live access loss. An admin pin or org default naming one is left as it is
and fails its runs with `pinned_connection_unavailable`, as after a live loss.
It touches no column `0077` changes. Its code is at tag `v1.0.0-beta.75`; it ran from the
`v1.0.0-beta.65` checkout.

## Detail — Per-connection URL allowlists (script `0034`)

**Not a runbook.** `@appstrate/activecampaign` 1.0.3, `wordpress` / `woocommerce` 1.0.4 and
`webhooks` 1.0.3 replace `allow_all_uris` with `authorized_uris` rendered from one URL field of
the connection (#1627, #1628); a connection whose field does not render has every call refused.
From this release a new or updated connection with such a value is refused at connect time, so
only connections stored before it can be in that state.
`0034` gives each ActiveCampaign connection without one `api_url = https://<account_name>.api-us1.com`
and keeps `account_name` (1.0.3 still declares it, optional, so `https://{{account_name}}.api-us1.com/…`
in saved prompts and skills keeps resolving), then lists every connection of the four
integrations whose URL field would not render — id and the form the field must take, never a
value (a query string passes only in the bare `webhook_url` entry). Run `--apply` just BEFORE
the deploy: it only adds a field, which the running 1.0.2 manifest ignores, so nothing is
refused in between; then the dry run again after it.

`set -a && . ./.env && set +a && bun scripts/migration/0034-integration-url-allowlists.ts` is the
dry run; `--apply` commits. Exit 1 while any connection is refused: its owner fixes the URL, and
an ActiveCampaign account on another API domain than `api-us1.com` edits its `api_url`.

## Detail — Stored manifests a connect or a run will refuse (script `0035`)

**Not a runbook, and it writes nothing.** The manifest write paths refuse each template or runtime
expression the platform does not evaluate (`findUnevaluableExpressions`): in a delivery template
(`http`, `env`, `files`) or in `authorized_uris`, any `{$…}` but `{$credential.<field>}`; in
`connect.login`, what `loginBlockIssues` lists (since #1773, every form outside the AFPS §7.7
evaluation profile). A stored manifest holding one still loads, and
fails at connect (`invalid_config`) or when the delivery renders. `0035` also lists each
`{{field}}` in a delivery template: it is sent as literal text. Separately, a run refuses as
`exfiltration` an auth that injects a credential without an `authorized_uris` list bounding its
hosts (`credentialUrlPolicy`); `allow_all_uris` beside a bounded list is dropped at run time and
the list served, so it is not reported.

`0035` prints each hit on every org integration draft and published version, tagged
`[expression]` or `[exfiltration]`, and exits non-zero while one remains — on any version, not
only `latest`: a range resolves older ones (an agent on `^1.0.0` runs 1.0.0 while 2.0.0 is
`latest`). Fix a draft by editing it. A published version is immutable: publish a fixed version
every range reaching the old one accepts (1.0.1 for a hit on 1.0.0), then delete the old one once
no agent pins it exactly (`DELETE /api/packages/integrations/{scope}/{name}/versions/{version}`);
a yanked version is still resolved, so delete it. System packages are skipped: the image ships
them.

`0035` also prints three advisories, which never make it exit non-zero (#1913, #1923). `[scope]`:
an `auths.*.required_scopes`, `scope_catalog` or `tools_policy.*.required_scopes` entry that is not one RFC
6749 scope token (`findInvalidScopeTokens`); the manifest still loads and runs, and its next save
is refused until the scope is fixed. `[default-tools]`: a `default_tools` entry the manifest
does not expose (`findUnexposedDefaultTools`): `hidden_tools` lists it, or it is a connect tool or
the upload companion of a hidden `api_call`; on a `remote` source that declares a `tools_policy`,
it is neither a `tools_policy` key nor an `api_call` tool; on a `none` source whose `_meta` keys
are all in the `dev.appstrate/` namespace, it is outside the manifest's catalog (the tools
`_meta["dev.appstrate/api"]` supplies, plus any `tools_policy` key). A `remote` or `local`
manifest so listed still loads and runs; its next save is refused until the entry is removed from
the default or, when a `remote` endpoint really serves the tool, the tool is declared in
`tools_policy` (`"<tool>": {}`). A `none` hit is a manifest the schema already refuses on read,
before this release as after it: nothing becomes unreadable at the deploy. The script reads no
mcp-server: a `local` default naming a tool its mcp-server does not declare is not listed, and is
refused at its next save or publish.
`[clear-secret]`: a credential field whose name holds `password`, `secret`, `token` or `key` and
whose schema marks it neither `writeOnly` nor `format: "password"`; the connect form masks by that
marking alone, so the field's input is shown in clear. Mark it in the draft and publish.

## Detail — End users' connections unshared (script `0036`, deleted, at tag `v1.0.0-beta.75`; drizzle `0080`)

**Not a runbook.** Its code is at tag `v1.0.0-beta.75`: drizzle `0086` drops `shared_with_org`,
which it writes, and `0132` renames `integration_org_defaults`, which it reads. Only a member shares
a connection (#1775); `0080` adds the CHECK
`integration_connections_end_user_not_shared` and refuses the boot, naming `0036`, while an end
user's connection is shared or named by an admin pin or an org default. The database must be at
`0078` (beta.65 deployed) before `0036`; on an older one, deploy beta.65 first.

Run the pre-flight query in the file header. With its first three counts at 0 / 0 / 0 there is
nothing to run; otherwise,
before the deploy and with the app container stopped (`docker stop`, not a Coolify stop):
`pg_dump`, then
`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0036-unshare-end-user-connections.sql`,
then deploy. It removes those connections from admin pins and org defaults (a set left empty is
deleted), unshares them, and lists the connections for the integrators and the pins and defaults,
with their org, for each org's admins. Member pins and other actors' schedule overrides naming one
are left failing loudly until re-picked, and counted (`*_kept`). An admin pin or org default
naming an id earlier deletions left dangling is counted, not rewritten: it fails its runs with
`pinned_connection_unavailable` until an admin edits it.

## Detail — Wildcards a public suffix leaves open, Shopify domains (script `0037`)

**Not a runbook, and it writes nothing.** `isHostUnboundedUriPattern` now judges a wildcard host
with the Public Suffix List, ICANN and private sections (#1656): a wildcard is bounded only under a
registrable domain written literally in the entry. `https://*.zendesk.com/**` and
`https://*.amazonaws.com/**` still pass; `https://*.co.uk/**`, `https://*.github.io/**` and, the
likeliest in an organization's integrations, `https://*.googleapis.com/**`,
`https://*.supabase.co/**` or `https://*.workers.dev/**` no longer do. A manifest whose injecting
auth lists one is refused on its next write, and every call carrying its credential is refused at
run time (`exfiltration`, the MITM listener's `credential not host-bounded`). On an auth that
injects nothing (a `custom` auth without `delivery.http`) the write passes, but every call that
substitutes a credential (`{{token}}` in a header, the URL or the body) is refused. `0037` prints
each such entry, on every auth of every org integration draft and published version, suffixing
the second kind `(refused when a credential is substituted)`. `0035` reports the injected ones
among its `[exfiltration]` hits; `0037` covers both and is the one pre-flight for this change
(`0035` need not be rerun). The fix is to list the hosts the integration calls literally
(`https://sheets.googleapis.com/**`) or to render a per-connection host
(`https://{$credential.host}/**`), then, as for `0035`: edit the draft, publish a version every
range reaching the old one accepts, then delete the old one.

`0037` cannot list the run-time refusals, which depend on the target: under an accepted
`https://*.amazonaws.com/**`, every `*.us-east-1.amazonaws.com` host and every S3 host is refused
(see the CHANGELOG); list such hosts literally.

`@appstrate/shopify` 1.0.3 replaces `https://*.myshopify.com/**` with
`https://{$credential.shop_domain}/**` and requires `shop_domain` to be `<store>.myshopify.com`.
`0037` decrypts each Shopify connection, inspects `shop_domain` alone and lists every connection
whose value is missing, does not render a host, or is not such a host — by id and reason, never
the value. Its owner updates the connection with the store's myshopify.com domain; until then
every call to the store is refused. `@appstrate/github` 1.0.6 lists its `githubusercontent.com`
hosts by name and needs nothing.

System integrations are not listed: the platform runs the version it ships, whatever an agent
pins, so the older `shopify` and `github` versions left in `package_versions` authorize nothing.

`set -a && . ./.env && set +a && bun scripts/migration/0037-verify-authorized-uri-host-bounds.ts`.
Exit 1 while a hit remains.

## Detail — Connection labels the database holds to the label rule (script `0038`, drizzle `0083`)

**Not a runbook.** A label reaches the model verbatim, as a value of the tools' `connection` enum
(#1786). `0083` replaces `integration_connections_label_not_empty` with the CHECK
`integration_connections_label_normalized` — the rule of `apps/api/src/lib/connection-label.ts`
in SQL — and refuses the boot, naming `0038`, while a label violates it. A database that ran `0032`
before `0077` holds none (production did); one that applied `0077` without `0032` may still carry
a provider identity stored raw before #1611, and `0032` can no longer run there.

Run the read-only pre-flight in the file header. At 0 there is nothing to run; otherwise, before
the deploy and with the app container stopped (`docker stop`, not a Coolify stop): `pg_dump`, then
`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0038-normalize-connection-labels.sql`,
then deploy. Only a refused label is rewritten: normalized as `0032` normalizes it, renamed
`<base> (n)` when another connection of the same (space, integration) keeps that label or an older
rewrite takes it, minted `Connexion N` when nothing is left. Every rewrite is listed with its label
before and after, so the owners can be told.

## Detail — Integrations an agent no longer requires by default (script `0039`)

**Not a runbook, and it writes nothing.** From this release a declared integration is optional
unless the agent sets `integrations_configuration.<id>.required: true` (#1830): a run whose
optional integration has no usable connection, is pinned to none or is switched off in the space
starts without it, with a launch warning, where it used to be refused. Ambiguity and breakage
still refuse. `0039` lists the agents this touches — draft, `latest` published version and the
version an enabled schedule's `version_override` pins, each declared integration printed
`required` or `optional` — and the enabled schedules firing them, so the authors who need a
refusal can mark the integration `required` before the deploy. It also counts the enabled
schedules whose `connection_overrides` hold an empty set, which no write could store before this
release: expected 0.
`DATABASE_URL=<platform> bun scripts/migration/0039-report-integration-deps.ts`. Exit 0.

## Detail — Stored token usage brought to the token-usage rule (script `0040`)

**Not a runbook.** From this release a run's `token_usage` is published as the strict `TokenUsage`
component (#1846): the four counters as non-negative integers, `tiers`, and no other key. Every
ingestion seam stores usage through `parseTokenUsage`, and the run read paths (REST, the
`run_metric` stream, finalize) project the column through it too (`readTokenUsage`): undeclared keys
and malformed `tiers` bands are left out of what is served, and a value malformed as a whole reads
as not recorded (`null`) and logs a warning on each read. `0040` lists every run whose stored value
`parseTokenUsage` keeps only in part, with the value before and after, and `--apply` writes what it
keeps back in one transaction, so storage holds what is served.

`--apply` only drops what the rule drops without loss: undeclared keys and malformed `tiers` bands.
No counter is changed or invented, and the `llm_usage` ledger, which `runs.cost` sums, is not
touched. A row written after the scan is left alone: the update matches the value it read. A row
malformed as a whole — not an object, or a counter that is not a non-negative integer, such as a
fraction the earlier rule accepted — is listed `MALFORMED` and never rewritten: its counters may be
real history, so an operator decides what it becomes. Until then the run's `token_usage` reads
`null` and each read logs the warning. While one remains the script exits 1, in both modes. It runs once, after the deploy: the release
stores usage only through the rule, so that pass sees every row that will ever need it, and until it
runs the read paths project the column anyway.
`DATABASE_URL=<platform> bun scripts/migration/0040-token-usage-shape.ts` is the dry run; `--apply`
commits, and is needed only when the dry run lists a run.

## Detail — Connections widened to org scope (script `0041`, deleted, at tag `v1.0.0-beta.74`; drizzle `0086`)

**Not a runbook.** From beta.67 a connection's scope was the tier of the OAuth client that
minted it (#1870): a system or org client, or none, gave an org-scoped row (`space_id` NULL); a
space's own client, or an end user, kept the row in its space. `0086` left every existing row
space-scoped. `0041` widened the user-owned rows whose client was not a space client: `space_id`
NULL, `origin_space_id` the old space, shares kept, a label the owner already held at org scope
renamed `<label> (n)`. End users' rows and space clients' rows (a space-tier auto client's
included) were left as they were. A widened row stayed usable in its origin space; no other member
gained it.

It printed the rows to widen, then widened one organization per transaction, and exited 1 unless
none was left. It ran in the deploy window, after the migrate service and `0044`, the app still
stopped (why: the `0045` section below).

Rollback:

| File             | Before its script                                                                                                                                                    | After its script                                                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0086`           | **One-way at boot**: it drops `shared_with_org` and sets `org_id` NOT NULL, which an older build reads and omits. Restore the `pg_dump` taken before the deploy.     | Same.                                                                                                                                                                                                             |
| `0087`           | **One-way at boot**: it sets `org_models.provider_id` NOT NULL with no default, which an older build omits on insert. Restore the `pg_dump` taken before the deploy. | Same.                                                                                                                                                                                                             |
| `0089`           | **One-way at boot**: it drops `integration_pins.created_by` and `integration_org_defaults.created_by`, which an older build writes. Restore the `pg_dump`.           | Same.                                                                                                                                                                                                             |
| `0041`           | n/a — it is a script, not a migration.                                                                                                                               | Reverting it would narrow rows back into their origin space; no script does, restore the dump.                                                                                                                    |
| `0043`           | n/a — it is a script, not a migration.                                                                                                                               | Merged clients are deleted; no script restores them, restore the dump.                                                                                                                                            |
| `0044` (deleted) | n/a — it is a script, not a migration.                                                                                                                               | Re-runnable: a second run inserts nothing. Revert: restore the `pg_dump`; the emptied `shared_space_ids` is not rebuilt from the table. Script deleted, at tag `v1.0.0-beta.74`; the column is dropped by `0130`. |
| `0045`           | n/a — it is a script, not a migration.                                                                                                                               | Revert: delete the member pins its `reason: migrated` audit rows name, or restore the dump.                                                                                                                       |

## Detail — Connection shares become rows (scripts `0044` (deleted, at tag `v1.0.0-beta.74`), `0043` (deleted, at tag `v1.0.0-beta.74`), drizzle `0089`)

**Not a runbook.** A connection's shares are rows of `integration_connection_shares`, one per
(connection, space), each with its foreign keys: a deleted space or connection takes its shares
with it. Drizzle `0089` creates the table, re-keys `integration_connections.origin_space_id` on a
space of the row's own org (`SET NULL` on that column alone, PostgreSQL 15+), and drops
`integration_pins.created_by` and `integration_org_defaults.created_by` (who set a pin or a default
is in the audit trail). It leaves `integration_connections.shared_space_ids` and its two CHECKs in
place, read only by `0044` and the boot guard (its unread GIN index goes); drizzle `0130` drops
them and refuses to apply while a row still holds an entry. A share row carries no author: who added it is in the audit trail (`share_added`).

`0089` copies nothing into the table: an app serving `0089` before `0044` has run sees no
existing share. So `0044` runs between the migration and the app's start, and the release refuses to
boot while a connection still holds an entry in `shared_space_ids` (a `0044` entry of `PENDING_DATA_SCRIPTS`, removed with the column by `0130`). `pg_dump` taken BEFORE the deploy, the app stopped, in this order:

1. Run the migrations alone — per deployment, as "Release beta.67" above says (`bun run db:migrate`
   on a local PostgreSQL) — it applies `0089` and the release's other drizzle migrations; the app
   stays stopped.
2. `0044 --apply` — app still stopped. It locks the target spaces `FOR KEY SHARE` in id order,
   copies each `(id, unnest(shared_space_ids))` into the table in the connection's org
   (`ON CONFLICT DO NOTHING`), skipping and printing a target space that no longer exists or
   belongs to another organization, empties `shared_space_ids` and bumps `updated_at` on every row
   that held one, then withdraws, as a live access loss does, the shares whose owner no longer
   reaches their space (other actors' schedules naming them disabled). Each share added is
   audited `share_added` (`reason: migrated`), each withdrawal `share_removed`
   (`reason: access_lost`), by the `system` actor. One transaction. A second run finds the column
   empty and inserts nothing, so a share withdrawn since stays withdrawn.
3. `0041` (above, deleted, at tag `v1.0.0-beta.74`), app still stopped: it kept the shares `0044` copied.
4. `0043` (deleted, at tag `v1.0.0-beta.74`), app still stopped — after `0044` and `0041`: space-tier auto-provisioned (DCR/CIMD) OAuth clients
   moved to their org tier, one per (integration, auth, issuer). The winner is the client of either tier minting the most
   connections, a tie going to the org-tier one (then the oldest, then the smallest id). Every
   other client of the key, org tier included, is merged into it: its connections are re-pointed
   (`client_ref`) and flagged `needs_reconnection` (their refresh token belongs to the merged
   registration), then it is deleted; a space-tier winner is then promoted as a space admin's
   promotion does. The user-owned rows of the key are widened to org scope, each audited
   `scope_widened` in the space it left by the `system` actor. One transaction per organization;
   it exited 1 unless no space-tier auto client was left.
5. `0045` (below, deleted, at tag `v1.0.0-beta.74`), app still stopped.
6. Start the app.

From the release tag `v1.0.0-beta.74`, `0044` is `set -a && . ./.env && set +a && bun scripts/migration/0044-connection-shares.ts` for the
dry run (rolled back), `--apply` to commit; it refuses to run with neither `DATABASE_URL` nor
`PGLITE_DATA_DIR` set (an embedded database is named, the platform stopped).

Rollback: see the table above.

## Detail — The connection a member made in a space pinned for the agents binding it there (script `0045`, deleted, at tag `v1.0.0-beta.74`)

**Not a runbook.** With no pin, default or override, a run binds the actor's one own connection of
an integration and answers `must_choose_connection` when they own several (#1929); a schedule fire
meeting that refusal disables the schedule (`connection_choice_invalid`) until a member enables it
again. `0041` and `0043` widen user-owned connections to org scope, so a member who connected one integration from
two spaces owns two connections in every space. `0045` stores "in this space, this member's
connection is the one made here" in the one form the model has for it, a member pin, where the data
shows the space bound that connection by default while the other existed.

A (space, member, integration) qualifies when the member, still one of the organization, owns
several connections usable in the space (`usableInSpace`), exactly one made there
(`coalesce(space_id, origin_space_id)`) and none of the others shared into it (`sharedInto`: a
shared row reached the space whatever its scope). For a qualifying tuple, an agent gets the pin
when the member's most recent run of it in that space recording the integration
(`runs.resolved_connections`, a schedule's fire included) bound exactly that connection by
`fallback_auto` and started (`runs.started_at`, set when the run row is inserted, never NULL) after each of the others was created. A later
binding of another source, or a connection made since, is the member's own word: no pin. Nor where
an org default names a set for the integration there, where they or an admin pinned the agent, nor
on a deleted agent or an inline run's shadow package. Each pin is audited
`integration.member_pin.upserted` by the `system` actor (`reason: migrated`).

It also lists, without writing, every enabled schedule running as a member of the organization in
a space, for each integration its agent declares (its draft or any published version) of which that member owns
several connections usable there, wherever they were made (a space they never connected from
included), when the schedule's `connection_overrides` names no set for it, no admin pin governs the
agent and no org default the integration: `binds through the pin` (the member's pin on that agent,
existing or written here) or `no pin: name the set` (its next fire answers
`must_choose_connection` and disables it: its member names a set on the schedule, or pins the
agent, and enables it again). End
users' schedules are not listed: their connections stay in their space
(`integration_connections_end_user_is_space`), so the widening changes nothing for them.

It refused to run unless `0041` and `0043` had left nothing, then printed per organization every
pin and every listed schedule with its space, member and verdict (`no pin: name the set` was the
list to act on). It ran after `0041` and `0043`, in the same window, the app still stopped: a fire
landing between `0041` and the pins it wrote would have disabled the schedule they were for.

Rollback: see the table above.

## Detail — Package shares folded into `space_packages` (script `0048`, drizzle `0100`)

**Not a runbook.** A package is placed in a space by its home, by being a system package, or by
its `space_packages` row — and nothing else (#2045). The row's `enabled` is its state there: a
package shared but never switched on is a row saying `false`. Drizzle `0100` gives
`space_packages` a `shared_by` column (who placed it; `SET NULL` with the account) and drops the
`DEFAULT true` of `enabled`. It leaves `package_shares` in place, read only by `0048` and the boot
guard; the next release drops it.

`0100` copies nothing: an app serving `0100` before `0048` has run no longer sees the packages that
were shared and never activated. So `0048` runs between the migration and the app's start, and the
release refuses to boot while `package_shares` holds a row (the `0048` entry of `PENDING_DATA_SCRIPTS`, `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). `pg_dump` taken BEFORE the deploy, the
app stopped:

1. Run the migrations alone (`bun run db:migrate`, or the migrate service); the app stays stopped.
2. `0048 --apply`, app still stopped. Each share becomes the row of its (space, package),
   `enabled = false` and `shared_by` copied, `ON CONFLICT DO NOTHING`: a space that had activated
   the package keeps its row and its state, and the row gains the `shared_by` it lacked. A share
   whose space belongs to another organization than the package is skipped and printed. A row of
   an organization package outside its home with no same-org share (an ORPHAN, a row in another
   organization's space included) placed it nowhere under the old rule and would silently place
   it under the new one: each is printed with its `enabled` and deleted. Per space it prints the
   placements before (old rule: system ∨ home ∨ same-org share) and after (new rule: system ∨ home
   ∨ row); they must be equal, or the transaction rolls back. It then empties `package_shares`, skipped shares
   included (nothing reads them, and none placed anything inside the org boundary), so the
   follow-up release drops an empty table. One transaction. With `package_shares` empty it writes
   and checks nothing — after the fold a row with no share IS a placement — so a second run writes
   nothing, and a database that never held a share keeps any orphan rows, now live (the boot guard
   cannot see them either). On such a database, list them before the deploy and decide by hand.
3. Start the app.

`set -a && . ./.env && set +a && bun scripts/migration/0048-fold-package-shares.ts` is the dry run
(rolled back); `--apply` commits. It refuses to run with neither `DATABASE_URL` nor
`PGLITE_DATA_DIR` set (an embedded database is named, the platform stopped). Rehearse on a restored
dump first: the per-space counts are the check.

Rollback: `0100` is one-way at boot — an older build inserts `space_packages` rows without
`enabled`. Restore the `pg_dump`. `0048` is re-runnable (a second run writes nothing); the emptied
`package_shares` is not rebuilt from the rows, so reverting it is restoring the dump.

## Detail — Organization icons pointing at an image in object storage (script `0049`, drizzle `0101`)

**Not a runbook.** Drizzle `0097` stored an uploaded organization logo as `image:<version>`, its
bytes in the `orgs` bucket. `0101` renames `organizations.logo` to `icon`, whose grammar
(`lucide:<name>`, `emoji:<one emoji>`, `data:image/webp;base64,<…>` or `data:image/png;base64,<…>`)
holds an image inline. An `emoji:` logo is still drawn as written, since an `emoji:` icon is read
leniently and only a write checks it is one RGI emoji; the platform no longer reads an `image:`
pointer nor the bucket. Only a database that applied `0097` before `0101` holds one (staging):
production never had the column, so the script has nothing to do there.

Run it in the SAME window as `0101`, right after it is applied (it refuses before), and before the
release serves traffic: a leftover `image:<uuid>` has the shape of an Iconify id
(`<prefix>:<name>`), so every viewer of that organization would fetch it from
`api.iconify.design`. With the platform's env loaded, since the
bucket is its storage (`S3_BUCKET`, else `FS_STORAGE_PATH`). The dry run prints the two counts:
organizations whose `icon` reads `image:`, objects in the `orgs` bucket. `--apply` sets those icons
to NULL (the organization renders its initial again), `updated_at` bumped, in one transaction, then
deletes every object of the bucket, and exits 1 unless both counts read 0 after. A second run finds
nothing; one that failed after the commit deletes the objects left.
`set -a && . ./.env && set +a && bun scripts/migration/0049-org-icon-images.ts` is the dry run;
`--apply` commits. It refuses to run with neither `DATABASE_URL` nor `PGLITE_DATA_DIR` set.

Rollback: none for the bytes. `pg_dump` and a copy of the bucket first if an image must survive.

## Detail — Overrides that narrowed an imposed set (script `0050`, deleted, at tag `v1.0.0-beta.74`)

**Not a runbook, and it writes nothing.** Until this release a launch override (a schedule's
`connection_overrides`, a run's) could narrow what an admin imposes: under an admin pin, or with none
an enforced org default, an override naming `[]` or a strict subset of the imposed set bound just
that subset. From this release the imposed set always binds whole and an override can only add to it
(#2043), so every such schedule **widens** at its next fire: it binds connections its owner had
dropped, and calls their accounts. `0050` lists them before the deploy.

It reads, in one READ ONLY transaction, `package_schedules.connection_overrides` against
`integration_pins` (the admin pin: `user_id IS NULL`, same space, agent and integration) and, where
there is none, `integration_org_defaults` (`enforce`, same space and integration). A schedule is
listed, enabled or not, once per integration entry whose set is `[]` or a strict subset of the
imposed set: org, space, schedule, name, enabled, agent, integration, its set, the imposed set and
the layer imposing it (`admin pin` or `enforced org default`). Sets compare as lowercase uuids,
ignoring order and duplicates. An entry naming an id outside the imposed set was never a narrowing
(it was refused as outranked) and is not listed; a soft default, a member pin and a pin to no
connection impose nothing a narrowing could cut. Then it prints the schedules (enabled / disabled)
counts. Stored runs are not reported: their `connection_overrides` are history, and `rerun_from`
replays the stored input only. `0 schedules — nothing widens.` is the clean answer, but not the
one to expect everywhere: until this release the run and schedule form's locked picker let a user
store `[]` (« Aucune connexion ») under an admin pin or an enforced default for a non-required
integration, so `[]` entries are expected wherever someone made that choice. Only a non-empty strict
subset could not come from the interface.

What to do with a non-zero count: nothing is rewritten. Tell each schedule's owner (`user_id` or
`end_user_id` of the row) before the deploy: the schedule will bind the whole imposed set, and
to keep it to fewer connections the imposition itself has to change (the admin pin or the enforced
default). Once the release is up the owner re-saves the schedule's connections, which stores the
set they mean to ADD to the imposed one, and a disabled schedule is read the same way before it is
enabled again.
`DATABASE_URL=<platform> bun scripts/migration/0050-report-narrowing-overrides.ts` (the code is at tag `v1.0.0-beta.74`). Exit 0.

## Detail — Auto-provisioned OAuth clients still flagged default (script `0051`, deleted, at tag `v1.0.0-beta.74`)

**Not a runbook.** An auto-provisioned (DCR) OAuth client is never a default: connect finds it by
its issuer, and neither a classic flow nor the default picker reads it. A row registered while DCR
clients were still flagged keeps `is_default = true`, which holds its tier's partial unique slot
(`idx_ioc_one_default`, `idx_ioc_one_org_default`). From beta.69 the platform reads every flag as
it stands: such a row would make the tier look defaulted, so the first manual client registered
there, or a space client promoted to the org, would land without the flag.

It ran in the beta.69 window, after the migrations and `0048` to `0050`, before the release served
traffic: `is_default = false`, `updated_at` bumped, on exactly those rows in one transaction. No
connection and no other client changed, and the effective default of every tier stayed the one it
was, since no picker read the flag. Nothing at beta.74 checked it at boot; script `0069` runs its
statement, and drizzle `0128` refuses to apply while such a row is left, naming `0069`.

Rollback: none needed; the flag was read by nothing.

## Detail — Run read state moved out of the notifications (script `0052`, drizzle `0103`)

**Run it once after deploying the release carrying drizzle `0103`; the app may keep running.** A
finished run's read state (the unread dot on a run, an agent's and a schedule's `unread_count`, the
Runs badge) used to be a run notification, a row of `notifications`, one per run and recipient, which also
put every finished run in the bell. From this release it lives in `run_reads`, written when a run
finishes, and a notification is written only for a run that ended `failed` or `timeout`: its type is
`run_failed`, and drizzle `0103` renames the stored `run_completed` rows. It creates `run_reads` empty, so until `0052` runs every run finished before
the deploy reads as read, and the bell still lists the old successful runs.

`0052` runs in one transaction: it copies every `run_failed` notification (read or not) into
`run_reads` (`ON CONFLICT DO NOTHING`, so a row the release already wrote wins), then deletes the
`run_failed` notifications whose `payload ->> 'status'` is neither `failed` nor `timeout`. It then adds
`agent_name` (from `runs.agent_name`) to the payload of the run notifications it kept, which the
release writes itself. It prints `run_reads_copied`, `run_notifications_removed`,
`run_notifications_named`, and `run_notifications_without_read_state`, which must be `0`. A second
run prints `0 0 0 0`. Rehearsed on Postgres 16 against seeded rows (a success,
a read failure, an unread end-user timeout, a share, and a row the release had already written):
copy, removal and the second pass behaved as stated.
`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0052-run-reads.sql`; under PGlite,
with the app stopped.

Between the deploy and `0052` the stored run notifications already carry the type `run_failed`
whatever their run's status, so the feed still returns those of successful runs: run `0052` in the
same window as the deploy.

Rollback: not supported without restoring the backup. `0103` re-states `notifications_type_valid`
without `run_completed`, the type the release before this one writes, so that release can record no
finished run (the insert is refused, logged, and the run shows neither unread nor in the bell); for
the same reason, do not serve the previous release beside this one. It also reads read state from
`notifications` only, so after `0052` every successful run reads as read.

## Detail — `runtime_tools` moves to `@appstrate/platform` (script `0053`)

**Not a runbook.** Nothing reads `runtime_tools` any more (#2197, #2199): `0053` rewrites the stored
agent manifests (`package_versions.manifest`, `packages.draft_manifest`) so that each declares
`@appstrate/platform` and keeps the tools it had. Its header is the authority on the rewrite, on
`--before`, on when it runs and on the exit codes.

Run: back up first (`pg_dump`; on the embedded database a copy of the stopped `PGLITE_DATA_DIR`),
then
`set -a && . ./.env && set +a && bun scripts/migration/0053-migrate-runtime-tools.ts --before <instant>`
is the dry run (rolled back); `--apply` commits. On the embedded database, name it:
`PGLITE_DATA_DIR=<dir> bun scripts/migration/0053-migrate-runtime-tools.ts --before <instant>`. There the platform applies the
schema migrations itself at boot, before the script, and a draft saved during that boot is newer
than a `--before` taken earlier: take `--before` once that boot is stopped. Its counts are
unmeasured: rehearse it on a restored production dump before the window and record them in the
Log.

Verify: it prints its mode and the database it targets, then per store what it rewrites, how many
of those gain the open `output.schema`, the malformed manifests it leaves, and after the rewrite how
many still carry `runtime_tools` and how many written before `--before` still lack the dependency.
Both "after" columns read 0, or count only listed malformed manifests. An immediate second run with
the same `--before` rewrites nothing.

Malformed: a manifest with a field the rewrite merges into that is not an object is listed and left
untouched, and its agent runs without the platform tools; the script exits 1 while one remains,
and with `--apply` the rewrite of the others stays committed. Fix each by hand, then re-run with
the same `--before`.

Rollback: not supported without restoring the backup. The previous release reads the tools an
agent selects from `runtime_tools`, which `0053` removes, so it would serve the rewritten agents
none of `log`, `note`, `pin` or `output`; for the same reason, do not serve it beside this one.

## Detail — `mcp-server` packages folded into their integrations (script `0054`)

**Not a runbook.** A local MCP server is no longer a package of its own: the integration declares it
inline (`source.server = { type, entry_point, mcp_config, tools }`), its payload (the server's files) sits in
the integration's own files and archive, the credential reaches it through the auth's `delivery.env`,
and `dependencies.mcp_servers` no longer exists (#2220). The release's drizzle migration `0106`
rebuilds the `package_type` enum without `mcp-server` (Postgres drops no value in place) and its
cast fails on a row still of that type, so **this script runs BEFORE the release's migrations**:
a database that boots the release first fails the migration batch (one transaction, nothing
applied) until the script has run. The script queries in raw SQL comparing `type::text`, so it reads
the schema of either release. The app stays stopped from step 1 to step 6:

1. `pg_dump` the database.
2. **Snapshot object storage.** `--apply` overwrites in place the archive of every rewritten
   integration, agent and skill version (bucket `agent-packages`, keys `{packageId}/{version}.afps`)
   and changed draft archives (bucket `library-packages`, `{org}/{agents|skills|integrations}/{id}.afps`),
   and queues the deletion of the server archives (`agent-packages` `{packageId}/{version}.afps`,
   `library-packages` `{org or system}/mcp-servers/{id}.afps`). `pg_dump` cannot undo any of that:
   copy both buckets whole (S3: `aws s3 sync` or the provider's bucket versioning; filesystem: the
   `FS_STORAGE_PATH` directory) and keep the copy until the release is verified.
3. `set -a && . ./.env && set +a && bun scripts/migration/0054-fold-mcp-servers.ts` is the dry run
   (rolled back, no storage written). It prints the database and the storage target first: check
   both (a script run without the platform's storage env reads `./data/storage`; it exits 2 when
   server versions exist and no server archive is readable). Read the table, every `note`, `orphan
server` line and above all every `UNFOLDED` line: a dry run with any `UNFOLDED` line must be
   resolved before `--apply`, which refuses anyway (prints them, writes nothing, exits 1).
   `UNFOLDED` identifies a draft or published version the script cannot convert. Restore any missing
   version archive that needs rewriting, including for an agent or skill whose only change is the
   removal of `dependencies.mcp_servers`. The migration needs that archive to establish whether
   the publisher must sign its replacement. Other causes include a missing server or draft payload,
   a pin matching no version, a `${user_config.K}` embedded in a larger value with no matching entry,
   and a path both packages hold with different bytes. For a conflicting path, remove or
   rename its own differing file (draft files, or publish a new version of a published one), then
   re-run; the script never picks between the two copies.
   For a signed version, or when `AFPS_SIGNATURE_POLICY=required`, run the dry run with
   `--signing-dir <private-directory>`. It writes the exact prospective unsigned bundles there,
   named by their canonical content digest. Give each request to the publisher for inspection.
   The publisher signs it from the Appstrate monorepo root on their machine after `bun install`: `bun packages/afps-runtime/bin/afps.ts sign <digest>.afps-bundle --key <trusted-key.json> --out <digest>.signed.afps-bundle`.
   Place the returned bundle alongside its request and repeat the dry run and apply with the same
   directory. Only its signature is imported. The platform verifies it against the actual migrated
   content under the configured trust root before any write. Keep the directory for retries. A
   note identifies each embedded server signature. It covers the server alone. An integration
   subject to the required policy still needs the publisher to sign its converted content.
4. `0054 --apply`. Per ORG integration still reading `source.server = { name, version }`, the server
   is resolved as the runtime did: a system server is its highest version; an org server goes by
   the pin, exact version (yanked included), then dist-tag name, then semver range, a missing pin
   meaning the `latest` dist-tag. A draft takes the server's published version resolved by its own
   pin (the server's draft only when the server has no published version). The manifest receives
   the server's `server` block and `tools`, and its `dev.appstrate/mcp-server` /
   `dev.appstrate/workspace` `_meta`; each `mcp_config.env[V]` carrying `${user_config.K}`
   placeholders becomes `delivery.env[V] = { value, sensitive }`, each placeholder replaced by the
   value of the auth entry whose `user_config_key ?? envKey` is `K` (`sensitive` if any is), and
   `user_config_key` is dropped everywhere. A whole-value placeholder matching no entry is dropped
   with a note (the old runtime delivered nothing); an existing `delivery.env[V]` is kept. The
   server's payload files join the integration's draft files and version archive. The migration
   excludes the server manifest and signature, reports identical bytes at a shared path, and
   recomputes each rewritten version's `integrity` and `artifact_size`. Changed working drafts
   drop any imported publisher signature. Agent and skill draft manifests stay in the database.
   Every org agent, skill and integration draft or version carrying
   `dependencies.mcp_servers` loses it, with archive and integrity. Then every `mcp-server` package,
   system ones included, is deleted with its versions, dist tags, `space_packages` rows and
   `mcp-server` dependency rows; its storage objects are queued on the deletion outbox in the same
   transaction. An organization server referenced by no integration is printed (id, organization)
   and deleted: it ran nowhere. System integrations are not rewritten: boot re-syncs them from
   `system-packages/`. But boot never deletes a version and holds no bytes for a superseded one, so
   every system integration version still on the retired shape (`ssh` 1.0.3, `github-git` 1.0.4) is
   deleted, printed `<id>@<version>`, with its dist tags, dependency rows and archive (outbox); the
   `packages` row stays. A `latest` tag that pointed at one is re-pointed to the highest remaining
   version (boot only sets `latest` when it registers a new version, not for one already stored).
   Every `mcp-servers:*` entry of the permission-bearing columns (`api_keys.scopes`,
   `oauth_clients.scopes`, `oauth_consents.scopes`, `oauth_refresh_tokens.scopes`,
   `oauth_access_tokens.scopes`, `space_roles.permissions`, and the space-delimited
   `cli_refresh_tokens.scope` and `device_codes.scope`) is removed, counted per column: the
   permission resource is gone, and a custom role still holding one is refused on its next edit.
   The `package_shared` notifications of an `mcp-server` package are deleted too. Before the commit the script verifies, in the transaction, that no org draft or
   version still has `source.server.name` and no `mcp-server` row is left, and rolls back otherwise.
5. Run the migrations (`bun run db:migrate`, or the migrate service); `0106` now passes.
6. Run `0053` (it runs after the migrations), then start the app.

`0053` rewrites agent manifests in the database only, so an agent version both scripts rewrite (one
carrying `dependencies.mcp_servers`) keeps in its archive the manifest `0054` wrote, as every version
`0053` rewrites keeps its archive.

Ordering of the writes: the database changes run in one transaction and the rewritten archives are
uploaded inside it, just before the commit, so the transaction (and its locks) stays open for the
whole upload: check `idle_in_transaction_session_timeout` on the database role. A failure before the
commit rolls the database back but may leave rewritten archives in storage under the same keys.
Keep the application stopped, restore storage availability and repeat the dry run with the same
signing directory. Once it shows zero `UNFOLDED` lines, repeat `--apply` using that directory.
The script recomputes the same archive bytes from the unchanged rows and the publisher's signed
bundles. A second `--apply` on a folded database writes nothing.

Rollback: restore the `pg_dump` AND the storage snapshot of step 2, together. The archives are
overwritten in place, so restoring the database alone leaves rewritten archives under rows whose
`integrity` no longer matches them (an integrity mismatch at run time), and the server archives
queued for deletion are gone once the outbox has run.

## 0057 — Run notification scope

If the candidate's `before-schema` check finds notifications outside their run's scope, stop writers and rehearse on the restore. Run `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0057-repair-run-notification-spaces.sql` (on PGlite, execute the SQL with the app stopped). The script corrects the space only when the original organization, the run's recorded actor and its current member or end-user record agree. It preserves recipient, read state and payload. A second execution updates zero corrected rows.

The last query lists identifiers of unresolved notifications. Check their recipients against the run and the historical membership or delivery records. A system run can have multiple recipients. Determine the intended tenant and recipient before an individual correction. Keep traffic closed until the preflight returns zero, including independently checked read markers and grants on later installations. Record the affected counts in the deployment log.

## Historical chat messages — `before-traffic`

`verify-beta68-upgrade.ts before-traffic` lists, under `chat · messages incompatible with history replay`, each stored message that `historicalChatMessageSchema` refuses, as `session_id=… seq=…`. The next turn in such a conversation is refused with a 400, so the check keeps chat closed. It prints identifiers only, never message content.

On the restore, read the shape of each listed row without its text. Every listed message keeps at least one line, whatever its JSON types:

```sql
SELECT m.seq, jsonb_typeof(m.content) AS content_type, m.content->>'role' AS role,
       jsonb_typeof(m.content->'parts') AS parts_type, p.position,
       jsonb_typeof(p.part) AS part_json_type, p.part->>'type' AS part_type,
       array(SELECT jsonb_object_keys(
         CASE WHEN jsonb_typeof(p.part) = 'object' THEN p.part ELSE '{}'::jsonb END)) AS part_keys
FROM chat_messages m
LEFT JOIN LATERAL jsonb_array_elements(
  CASE WHEN jsonb_typeof(m.content->'parts') = 'array' THEN m.content->'parts' ELSE '[]'::jsonb END
) WITH ORDINALITY AS p(part, position) ON true
WHERE m.seq IN (/* listed seq values */)
ORDER BY m.seq, p.position;
```

The refused shapes are: content that is not an object, a role other than `user` or `assistant`, a message whose `parts` is missing or not an array, a part that is not an object, a text part without `text`, a file part without `mediaType` or without an `upload://` / `appfile://` URL, and a `data-agent-prompt` part outside a user message, repeated in one message, or whose `data` is not `{ name, title, text? }`. Repair them with the next numbered script, written against the exact shape found and rehearsed on the restore. Never edit the rows by hand in production. Re-run `before-traffic` until the count is `0`, then reopen chat.

## Detail — Marked OAuth refresh tokens deleted (script `0056`)

**Run it once after deploying the release that ends OAuth tokens by deleting them (#2325), inside or after the deploy window; the app may keep running.** Better Auth reads a refresh token marked `revoked` and presented again outside the reuse window as stolen, and deletes every refresh token of that (client, user) pair on every resource, other orgs included. Until this release the platform marked tokens at member exit and at password change, and `0019` did the same; the code now deletes them, but the rows already marked are still in the database and each is a trigger a stale client can pull.

`0056` deletes the refresh tokens with `revoked IS NOT NULL AND rotated_at IS NULL`: Better Auth's own rotation sets `rotated_at` with `revoked`, so a marked row without it was ended administratively (the platform, `0019`, `/oauth2/revoke`, or Better Auth's sign-out of a session's non-`offline_access` refresh tokens). Such a token grants nothing, so no access changes. Rotated-out rows (`rotated_at` set) are kept: they are Better Auth's reuse detection. `rotated_at` exists since drizzle `0057`; a row rotated before it is deleted too, losing only replay detection on an already dead token. The access-token rows of a deleted refresh token go through the `refresh_id` cascade; nothing else is touched.

It prints `marked_to_delete` / `rotated_kept` / `live_kept` (read-only preview), `refresh_tokens_deleted`, and `marked_refresh_tokens_left`, which must be `0`. A second run prints `0` deleted. `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0056-delete-marked-oauth-refresh-tokens.sql`; under PGlite, with the app stopped. Idempotent.

Rollback: not possible without restoring the backup, and not needed: the deleted rows granted nothing.

## Detail — Model credentials' `needs_reconnection` column mirrored from the blob (script `0058`, drizzle `0114`)

**Required before the release that makes the column the only authority (drizzle `0118`, #2437) starts, and before upgrading past the floor `v1.0.0-beta.74`; nothing checks it at boot.** `0114` added `model_provider_credentials.needs_reconnection` defaulting to `false`, as a mirror of `blob.needsReconnection`. From #2437 on, the column is the only authority and the blob's flag is no longer read, so a model credential flagged dead before `0114` would read as alive and be used again until `0058` copies the flag into the column.

`0058` copies the blob's flag into the column. Dry run by default: it lists the unflagged rows whose blob says flagged (`id`, provider) with `unflagged rows scanned`, `blob flagged, column not` and `unreadable`, and writes nothing. `--apply` sets `needs_reconnection = true` on exactly those rows in one transaction and exits 1 unless none is left. A blob that cannot be decrypted is listed and left alone. Idempotent: a second run finds nothing. Nothing else is touched, and the rows' tokens stay as they are.

`set -a && . ./.env && set +a && bun scripts/migration/0058-model-credential-needs-reconnection-mirror.ts [--apply]`; under PGlite, the database named and the app stopped (`lib/database-target.ts`). Rehearse on a restored dump and record the counts in the Log below.

Rollback: restore the backup, or set the column back to `false` on the listed ids; not needed, the rows are dead either way.

## Detail — Personal-space default preset role moved to its column (script `0060`, drizzle `0118`)

**Run after drizzle `0118` has applied (the column does not exist before), before the platform serves, and before upgrading past the floor `v1.0.0-beta.74`; nothing checks it at boot. Sequence: migrate, run the script, restart.** The default role of members in their personal space was the `org_settings` key `personal_space_role` when a preset; `0118` adds the typed column `organizations.personal_space_preset_role` and the platform reads nothing else, so until `0060` has run a preset default below `admin` is ignored.

`0060` copies the key into the column for each organization that holds it, then removes the key. `updated_at` is left alone. One transaction, dry run by default (each organization is printed with the column's value), `--apply` commits, a second `--apply` writes nothing.

`set -a && . ./.env && set +a && bun scripts/migration/0060-personal-space-preset-role.ts [--apply]`; under PGlite, the database named and the app stopped (`lib/database-target.ts`).

Rollback: restore the `pg_dump`; the key is not rebuilt by any script.

## Detail — Stored chat tool parts brought to the current stamps (script `0061`)

**Display only; not a boot guard.** Two contracts of a stored tool part changed and the readers keep no compatibility read. (a) The spaces a successful call acted in were stored as `output.actedSpaceIds`; they now live only in `resultProviderMetadata.appstrate.actedSpaceIds` (`appstrateToolPartMetadataSchema`). (b) The model-facing `[turn budget] …` note was the trailing text block of a tool result, recognised by its text; it is now recognised only by its `_meta` marker (`turnBudgetNoteBlock`). Not running `0061` has one effect: an old conversation loses the space badge of its calls and shows the budget note text in the old results. Nothing is refused, nothing is lost; the app may keep running.

`0061` rewrites `chat_messages.content` only (no other column, the table has no `updated_at`). (a) For each tool part whose output carries `actedSpaceIds`, a list of strings moves into `resultProviderMetadata.appstrate.actedSpaceIds` (merged with the metadata already there, a present value is never overwritten) and the key leaves the output, which is what the chat persists for the same call today; a value that is not a list of strings is dropped from the output and stamped nowhere. (b) The trailing block of a stored result (`output.content`, or a bare block array) that starts with `[turn budget] ` and carries no marker is replaced by the block `turnBudgetNoteBlock` produces. Dry run by default: it prints `messages scanned`, `parts rewritten (actedSpaceIds)`, `dropped (malformed actedSpaceIds)`, `blocks marked (turn budget)` and `rows changed`, and writes nothing. `--apply` commits per page of 100 rows (each page selected `FOR UPDATE`, rewritten and committed in its own short transaction, `lock_timeout` 5s), so the app can keep running and an interrupted run is re-run to resume; the final verification runs outside any write transaction and the script exits 1 unless none is left. Idempotent: a second run finds nothing.

`set -a && . ./.env && set +a && bun scripts/migration/0061-chat-tool-part-stamps.ts [--apply]`; under PGlite, the database named and the app stopped (`lib/database-target.ts`). Rehearse on a restored dump and record the counts in the Log below.

Rollback: restore the backup; not needed, the rewritten form is the one every reader understands.

## Detail — Model connections and models joined to a model configuration (script `0062`, drizzle `0119`)

**Run after drizzle `0119` has applied, before the platform serves: the release refuses to boot while a connection or an organization model has no `config_id` (the `0062` entry of `PENDING_DATA_SCRIPTS`). Sequence: migrate, boot refused by the guard, run the script, restart.** A model is now served by the connections of its configuration (`model_configs`), never by a binding of its own; `0119` adds the table and the nullable `config_id` columns and keeps the retired `model_provider_credentials.base_url_override`, `org_models.provider_id` and `org_models.credential_id` for this script only.

`0062` joins every connection and organization model to a model configuration, decides each configuration's `provided_by`, merges duplicate non-aliased models and removes the retired `personal_model_credentials` setting. The rules, and every line the report prints (`UNSERVED PERSONAL CONNECTION`, `KEPT ORGANIZATION`, `UNREGISTERED PROVIDER`, `UNCHOSEN ENDPOINT`, merge losses, serving changes), are in the header of `0062-model-configs.ts`. One transaction per organization, dry run by default, `--apply` commits and exits 1 unless no row is left; a second `--apply` writes nothing.

`set -a && . ./.env && set +a && bun scripts/migration/0062-model-configs.ts [--apply]`; under PGlite, the database named and the app stopped (`lib/database-target.ts`). Rehearse on a restored dump and record the counts in the Log below.

Rollback: restore the `pg_dump`; merged models are deleted.

## Log

| #    | date                | what                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0001 | 2026-08-26          | `files.id` `doc_` → `file_` and every reference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 521 / 25 / 64 / 59                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 0002 | 2026-08-26          | `chat_messages`: `document://file_` → `appfile://file_`, finishing 0001's write 4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 59                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 0003 | 2026-08-28          | `app_` → `spc_` space ids (+18 FK columns), `applications:*` scopes, `end_user:` realms, `level` vocabulary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 10750 id rows (33 `spaces` + 10717 across the 18 columns) / 32 scopes / 1+1 realms / 16 reasons / 1 `level`; 17 FKs dropped + restored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 0004 | not applied         | oauth `resources` columns (0006) on a watermark-drifted DB — not rehearsed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | unmeasured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0005 | 2026-08-28          | AFPS `delivery.http.prefix`: bare auth scheme → separator-carrying (`"Bearer"` → `"Bearer "`), both manifest stores — **one deploy with the `integrationManifestSchema` (1d) gate**; run it FIRST, both spellings render alike under the old code                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 126 `package_versions` / 77 `packages.draft_manifest`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0007 | not applied         | skills: quote the `description:` lines `yaml` cannot parse, so their drafts are savable again under the SKILL.md frontmatter gate — **run after deploying the gate**; `.ts`, dry-run by default, `--apply` to write                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 17 of 66 skills fixable, 3 need a manual edit (2 `name`, 1 over-long description) — counted on production, NOT rehearsed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 0008 | 2026-09-17          | org role `viewer` → `guest` + an explicit `viewer` `space_members` row in every space that exists; pending invitations and legacy OAuth signup clients carry the same current-space snapshot — **run between drizzle `0056` and bringing the new version up**; viewers are locked out in between                                                                                                                                                                                                                                                                                                                                                                                                           | unmeasured — the script prints before/after counts and aborts if any survives. This deployment ran it on nothing: production held 2 viewer members (2 orgs, 1 space each) and 2 accepted viewer invitations on 2026-09-09, moved off `viewer` by hand so the whole rollout could ship as one release — see step 3. **Ran in the beta.58 window.** Read back 2026-09-18: 0 `viewer`, 2 `guest` — the end state this file shares with `0012` and `0017`; the per-script counts it printed were not captured                                                                                                                                                                                                    |
| 0009 | not needed          | `org_invitations`: cancel older duplicate pending rows per (org, email) so drizzle `0056` can create `uq_org_invitations_pending` — **run before the drizzle batch when the rollout pre-flight counts any**; a duplicate pair needs two creates that raced                                                                                                                                                                                                                                                                                                                                                                                                                                                 | unmeasured — prints the duplicate-pair count before/after, after must be 0. **Not run.** Its precondition, `uq_org_invitations_pending`, exists — and the batch that creates it applies in ONE transaction, so it could not have committed had the pre-flight counted a duplicate                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 0010 | 2026-09-17          | the billing module's billing tables out of the database it used to run on and into the platform database, under the `drizzle.ee_migrations` journal — **run with the platform stopped, before deploying the release that moves the module in-tree**; the source prefix is detected and its level READ from its own journal (`cloud_*` at `0003` is production's), reads `EE_SOURCE_DATABASE_URL` + `DATABASE_URL`, `.ts`, dry-run by default, `--apply` to copy. A target the module has already booted against is NOT a problem: the watermark `init()` seeds in `ee_billing_cursor` is replaced by the source's                                                                                          | unmeasured — prints the per-table source/target counts and exits non-zero on any mismatch; refuses a mixed prefix, a source below `0003` or with no journal, an unknown `ee_`/`cloud_` table, a source-only column, or a target holding billing rows in any table but the seeded cursor (exit 1, nothing written), so a second `--apply` refuses rather than double-counting. That last refusal prints both sides' counts and never tells anyone to empty a database — the source is the only record of what was copied. **Ran in the beta.58 window**, and it is the release's one irreversible step. Read back 2026-09-18: `drizzle.ee_migrations` at 8, 31 `ee_billing_accounts`, 717 claimed ledger rows |
| 0011 | 2026-09-17          | `oauth_clients.self_service` set from the `metadata` JSON key `selfService`, which drizzle `0057` leaves behind when it adds the column — **run after the drizzle batch**, which the API refuses to boot past until this has run; rows whose `metadata` is not valid JSON are skipped, not rewritten                                                                                                                                                                                                                                                                                                                                                                                                       | unmeasured — prints the count it will fold before and after, after must be 0. **Ran, or had nothing to fold.** Read back 2026-09-18: 0 `oauth_clients` rows left NULL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0012 | 2026-09-17          | `org_invitations` reading `viewer` with a status other than `pending` — the history `0008` deliberately leaves alone — mapped to `guest`, so drizzle `0059` can recreate the type without the value; **run right after `0008`**                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | unmeasured — prints the history and pending counts before and after, history after must be 0. **Ran in the beta.58 window.** Read back 2026-09-18: 0 rows read `viewer`, in history or pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 0013 | 2026-09-17          | `org_models`: keep the oldest un-aliased row per (org, credential, model), repoint `organizations.default_model_id` / `space_packages.model_id` / `package_schedules.model_id_override` / `llm_usage.model` at it and delete the younger copies, so drizzle `0062` can create `uq_org_models_unaliased_binding` — **run before the drizzle batch when the pre-flight above counts any**; a duplicate needs two `POST /api/models` for the same pair                                                                                                                                                                                                                                                        | prints the duplicate-binding count before/after (after must be 0) and the four dangling-reference counts (all must be 0). **Ran in the beta.58 window**, before the drizzle batch that creates `uq_org_models_unaliased_binding`: 1 duplicate binding removed. Read back 2026-09-18: the index exists                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0014 | 2026-09-17          | every organization package given a `home_space_id` — its ONE write-authority space (drizzle `0063` adds the column NULL everywhere, i.e. admin-only): exactly one installation → that space, several → the oldest `installed_at` **printed for review before `COMMIT`**, none → the organization's DEFAULT space (drizzle `0067` forbids a homeless organization package, and `0014` ends by `VALIDATE`ing that check); **run between the drizzle batch and bringing the new version up**, the `0008` shape; serving traffic in between costs every non-owner author and every API key write access to their own packages                                                                                  | unmeasured — prints the NULL-home count before and after (after must be **0**) and the ambiguous list in between. **Ran in the beta.58 window.** Read back 2026-09-18: `packages_org_package_has_home` is `convalidated = true`, which `0014` is what does, so every org package that is not `ephemeral` has a home                                                                                                                                                                                                                                                                                                                                                                                          |
| 0015 | not run — by design | one personal space per existing `org_members` row (`spaces.owner_user_id`, drizzle `0064`) — **run AFTER the release is deployed and validated, never inside the window**: `provisionMember` creates them at every membership door and `GET /api/spaces` repairs the caller's own, so nothing is degraded while this has not run; what it buys is the members who do not log in soon. **Pre-flight the space count first** — it inserts one row per membership, and nothing counts spaces for a quota today                                                                                                                                                                                                | unmeasured — prints the membership count and the missing-personal-space count before and after; after must be 0. **Deliberately outstanding.** Read back 2026-09-18: 6 personal spaces against 50 memberships, the 6 created by `provisionMember` at a membership door rather than by this script. Pre-flight the space count before running it                                                                                                                                                                                                                                                                                                                                                              |
| 0016 | 2026-09-17          | one `package_shares` row (`shared_by` NULL) per `space_packages` row sitting outside its package's home, so the placement rule drizzle `0063` + `0065` carry — a package is readable from its home and from the spaces it is shared into, never from the fact that somebody installed it — does not hide every pre-existing team installation at the first request; **run inside the window, right after `0014`**, whose `home_space_id` it reads                                                                                                                                                                                                                                                          | unmeasured — prints the installations-outside-home count and the without-share count before, and the without-share count after, which must be 0. **Ran in the beta.58 window.** Read back 2026-09-18: 4 `package_shares` rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 0017 | 2026-09-17          | the 2 org members moved off `viewer` **by hand** on 2026-09-09 (to `member`, the only value available before drizzle `0056` added `guest`) given the shape `0008` writes for a real viewer: one `viewer` `space_members` row per TEAM space of their org, then `member` → `guest`. `0008` cannot see them — its `WHERE role::text = 'viewer'` is the empty set — while `member` + `spaces.default_role = 'operator'` is write access in every open space; **run inside the window, right after `0008` and `0012`**                                                                                                                                                                                         | 2 pairs counted on production read-only 2026-09-17 (31 `owner` / 16 `admin` / **2 `member`** / 0 `viewer`), NOT rehearsed against a restored dump — prints the per-pair role before and after and aborts on any uncovered (user, team space) pair. **Ran in the beta.58 window**, right after `0008` and `0012`; the end-state witness is the one in `0008`'s row                                                                                                                                                                                                                                                                                                                                            |
| 0018 | 2026-09-23          | realign a database created before the `0000_init.sql` squash with the schema the chain builds (#1507): 60 `timestamp` → `timestamptz` (values read as UTC, triggers read back and recreated), `package_type` rebuilt without `provider`/`tool` after deleting the 16 packages of those types and the 148 derived dependency rows, 19 auto-named constraints renamed, 6 missing constraints added and validated, `idx_runs_space_id` dropped — **run with the app container stopped** (`docker stop`, not a Coolify stop); list the 19 deleted versions' object-storage keys first (query in the header)                                                                                                    | rehearsed 2026-09-23 on the pre-beta.60 dump: 6.0 s, idempotent (second run 0.3 s, nothing changed), catalog diff against a migrate-built DB **empty**, beta.60 boots clean on it. **Ran on production 2026-09-23**, after the beta.61 deploy, the app container stopped 17 s: 5.4 s, the same 148 / 2 / 16 / 19 / 16 rows deleted. Read back: catalog diff against `packages/db/schema-catalog.txt` empty                                                                                                                                                                                                                                                                                                   |
| 0019 | 2026-09-23          | credentials of members removed before the leave-organization release: `api_keys` whose creator is no longer a member of the key's org, and opaque OAuth refresh/access tokens of the org's own clients or bound to its MCP resource URI (`<APP_URL>/api/mcp/o/<org_id>`) whose user is no longer a member — `revoked_at` / `revoked` set where NULL; **run once after deploying the release**, with `-v app_url=<APP_URL>`                                                                                                                                                                                                                                                                                 | 0 / 0 / 0 counted on production read-only 2026-09-23, NOT rehearsed against a restored dump — prints the key / refresh / access counts before, re-runs the same predicates against the tables after and aborts if any is non-zero. **Ran on production 2026-09-23 as a witness**: before 0 / 0 / 0, after 0 / 0 / 0, `COMMIT`                                                                                                                                                                                                                                                                                                                                                                                |
| 0020 | 2026-09-25          | custom space roles (`space_roles`) holding a permission without the read it requires (#1513; the gated list is in the file header): the canonical read appended once, `updated_at` bumped, nothing removed — **run once BEFORE deploying the image that enforces the rule**; dry run by default, `-v apply=on` to commit                                                                                                                                                                                                                                                                                                                                                                                   | Rehearsed 2026-09-23 on an 8-role synthetic fixture covering every rule branch (incl. `runs:delete` alone): apply → 4 roles / 7 reads added, the other 4 untouched; rerun → 0 rows. SQL body run in PGlite; psql wrapper (dry run / invalid `apply` → ROLLBACK) on postgres:16-alpine against the previous `gated` list; `gated` machine-checked equal (33/33) to `readGrantsFor`. The dry run lists every offending role; the apply aborts unless 0 are left and every captured row holds its old entries plus its new reads. **Ran before the beta.62 deploy**: 0 roles; a dry run after it read 0                                                                                                         |
| 0021 | 2026-09-25          | `space_id` → `spaceId` inside `org_invitations.space_assignments` and `oauth_clients.signup_space_assignments` — **run inside the deploy window**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | prints before/after counts, aborts if any row still carries `space_id`. **Ran in the beta.62 window**: 0 rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 0022 | 2026-09-25          | unrevoked `api_keys` whose `key_prefix` starts with `ask_` (the retired format) → `revoked_at` = now() — **run once after deploying the release carrying the `apst_` format**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | prints before/after counts, aborts if any `ask_` key is left unrevoked. **Ran after the beta.62 deploy**: 13 `ask_` keys revoked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0023 | not applied         | READ-ONLY pre-flight: integration drafts and published versions whose JSONPaths (`identity_claims`, `connect.login` `jsonpath` selectors and criteria) the strict subset refuses on read — **run BEFORE deploying; exits non-zero until every one is fixed**                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 0024 | 2026-09-25          | READ-ONLY pre-flight for #1458: `@appstrate/ssh` connections rendering no egress under 1.0.1 (expected 0); informational blast radius (third-party local integrations' `authorized_uris` / `allow_all_uris` + connection counts) — **run BEFORE deploying, with the platform env loaded; exits non-zero until every one is fixed**                                                                                                                                                                                                                                                                                                                                                                         | read-only. **Ran for the beta.62 deploy**: 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 0025 | 2026-09-25          | `reasoningLevel` → `reasoning_level` inside `runs.generation_config`, `runs.generation_config_override`, `space_packages.generation_config` and `package_schedules.generation_config_override` (an existing `reasoning_level` wins) — **run inside the deploy window**                                                                                                                                                                                                                                                                                                                                                                                                                                     | prints before/after counts, aborts if any row still carries `reasoningLevel`. **Ran in the beta.62 window**: 139 + 9 rows rewritten                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 0026 | 2026-09-25          | snake_case for every non-conforming top-level key of `integration_connections.identity_claims` (`accountId` → `account_id`, `avatarUrl` → `avatar_url`, …; generic regexp, an existing snake_case twin wins) — **run once after the deploy**                                                                                                                                                                                                                                                                                                                                                                                                                                                               | prints the rows to rewrite (and those holding both spellings) before, aborts naming any key the write-path rule still refuses. **Ran after the beta.62 deploy**: 54 connections rewritten                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 0027 | 2026-09-25          | `package_id` / `agent_id` → `packageId`, `run_id` → `runId` inside `notifications.payload` — **run inside the deploy window**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | prints before/after counts, aborts if any row still carries a snake key. **Ran in the beta.62 window**: 3261 rows rewritten                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 0028 | 2026-09-25          | `logoUrl` / `primaryColor` / `accentColor` / `supportEmail` / `fromName` → snake_case inside `spaces.settings.branding` (an existing snake_case twin wins) — **run inside the deploy window**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | prints before/after counts, aborts if any camelCase branding key survives. **Ran in the beta.62 window**: 0 rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0029 | 2026-09-25          | READ-ONLY pre-flight: org integration drafts and `latest` published versions declaring a non-snake_case `identity_claims` key (`accountId`, …) or `identity_outputs` entry, which `extractIdentity` no longer reads (system packages skipped — fixed by this release) — **run BEFORE deploying; exits non-zero until every one is fixed**                                                                                                                                                                                                                                                                                                                                                                  | read-only. **Ran for the beta.62 deploy** and exited non-zero: integrations of three organizations still declared camelCase keys, and the release shipped with them. One organization's were republished 2026-09-26; the others are left to their owners, a reconnect answering 409 `identity_mismatch` until then                                                                                                                                                                                                                                                                                                                                                                                           |
| 0030 | 2026-09-25          | `org_models` of a named provider outside Pi's offer deleted (backed up to a file), an org default naming one repointed to a surviving row of its credential or NULL, other pointers set to NULL (#1549) — **run inside the deploy window, before the new image boots, after `bun run verify:system-models` passes**; `.ts`, dry-run by default, `--apply` to commit                                                                                                                                                                                                                                                                                                                                        | **Ran in the beta.62 window**: 6 `org_models` rows deleted (backed up to its file), 2 pointers rewritten                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 0031 | 2026-09-25          | `google-ai` model provider retired (#1568): its `model_provider_credentials` and every `org_models` row bound to one deleted, the org default / space pin / schedule override naming such a model set to NULL — **run inside the deploy window, before the new image boots**                                                                                                                                                                                                                                                                                                                                                                                                                               | 0 — rehearsed 2026-09-25 on a restored production dump (PostgreSQL 16.15, drizzle `0068` + `0069`–`0073`): every before count 0, production holding no `google-ai` credential; `COMMIT` in 214 ms, a rerun a no-op. Prints before counts, aborts unless all zero after. **Ran in the beta.62 window**: 0                                                                                                                                                                                                                                                                                                                                                                                                     |
| 0032 | 2026-10-07          | connection snapshots and overrides → sets, schedule override keys a governing admin pin or enforced default outranks dropped, the old fallback's implicit shared picks frozen as member pins, labels normalized and deduped per (space, integration) (#1610) — **run with the app container stopped** (`docker stop`, not a Coolify stop), **after `0033`, before the drizzle batch** (`0077`); psql only, with `-v ran_0033=1` (it refuses without), PostgreSQL 16+, a UTF8 database; deleted, at tag `v1.0.0-beta.75`: drizzle `0077` drops the scalar it writes and `0132` renames `integration_org_defaults`, which it reads                                                                           | rehearsed 2026-10-07 on a production dump: 1.3 s, every after count 0, then `0077` + `0078` in 2.1 s. Prints before/after counts (every after reads 0); skipped, `0077` refuses a scalar or a duplicate label, not a missing drop, freeze or normalization. **Ran in the beta.65 window**: 107 / 2736 / 11 rows rewritten, 12 labels renamed, every after count 0, 2.8 s; `0077` + `0078` applied at the redeploy                                                                                                                                                                                                                                                                                            |
| 0033 | 2026-10-07          | user-owned shared connections whose owner no longer reaches the space (left the organization, removed, demoted, the space closed) unshared with the service's predicate, every organization in one transaction — **run FIRST in the window, app container stopped, before `0032`**; `.ts`, dry run by default, `--apply` to commit                                                                                                                                                                                                                                                                                                                                                                         | rehearsed 2026-10-07 on a production dump: 1.5 s — prints the database it is connected to and every id it unshares; idempotent, a second run prints 0. **Ran in the beta.65 window**: 0 unshared                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | ; deleted, at tag `v1.0.0-beta.75`, with `0032`, the script it prints the command of |
| 0034 | 2026-10-07          | ActiveCampaign connections without `api_url`: `api_url` derived from `account_name` (`https://<account_name>.api-us1.com`), `account_name` kept; then a READ-ONLY audit of `@appstrate/{activecampaign,wordpress,woocommerce,webhooks}` connections whose URL field no longer renders an allowlist (#1627, #1628) — **`--apply` just BEFORE the deploy, dry run again after it**, env loaded (it decrypts); `.ts`, dry run by default, `--apply` to commit                                                                                                                                                                                                                                                 | rehearsed 2026-10-07 on a production dump: 1.3 s, a second `--apply` rewrites nothing — prints every rewritten id and every refused id with its reason, exit 1 while any is refused; idempotent, a second run rewrites nothing. **`--apply` ran in the beta.65 window, before the app stopped**: 2 connections scanned, 0 rewritten                                                                                                                                                                                                                                                                                                                                                                          |
| 0035 | 2026-10-07          | READ-ONLY pre-flight: org integration drafts and published versions holding a template or runtime expression the platform does not evaluate (`findUnevaluableExpressions`), a `{{field}}` in a delivery template, or an injected credential runs will refuse as `exfiltration` (`findUnboundedInjectedCredentials`, filtered to what `credentialUrlPolicy` refuses) (#1641); also lists, without failing, scopes that are not one token and secret-named credential fields the connect form shows in clear (#1913), and `default_tools` entries the integration does not expose (#1923) — **run BEFORE deploying; exits non-zero while a hit remains** (a range resolves older versions too)               | read-only — prints every hit and the per-kind totals. **Ran before the beta.65 deploy**: exit 1 on 8 hits (7 expressions across four published versions of one integration, 1 `exfiltration` on a draft); the release shipped with them, left to their owners to republish. The same 8 on a production dump 2026-10-08                                                                                                                                                                                                                                                                                                                                                                                       |
| 0036 | not needed          | end users' connections removed from admin pins and org defaults (a set emptied → its row deleted), then unshared (#1775) — **run before deploying the release carrying drizzle `0080`, app container stopped, on a database at `0078` (beta.65 deployed)**, only when the first three counts of the header's pre-flight are not 0 / 0 / 0 (its two dangling-id counts are informational: those pins and defaults are not rewritten); `0080` refuses the boot while an end user's connection is shared or named by an admin pin or an org default; deleted, at tag `v1.0.0-beta.75`: drizzle `0086` drops `shared_with_org`, which it writes, and `0132` renames `integration_org_defaults`, which it reads | prints before/after counts, every pin and default it rewrites and every connection it unshares, aborts unless all after counts are 0; idempotent. **Not run**: the header's pre-flight read 0 / 0 / 0 / 0 / 0 on a production dump 2026-10-08, and beta.66 shipped without it                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 0037 | not needed          | READ-ONLY pre-flight: `authorized_uris` entries of any auth of an org integration draft or published version whose wildcard is not under a literal registrable domain (Public Suffix List), and `@appstrate/shopify` connections whose `shop_domain` is not a `<store>.myshopify.com` host (#1656) — **run BEFORE deploying, env loaded (it decrypts); exits non-zero while a hit remains**                                                                                                                                                                                                                                                                                                                | read-only — prints every hit (never a value) and the totals. **Not run on production**: 0 refused entries and 0 `@appstrate/shopify` connections on a production dump 2026-10-08, and beta.66 shipped without it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0038 | not needed          | connection labels the `integration_connections_label_normalized` CHECK refuses, normalized as `0032` does (line breaks → space, control, invisible and bidi code points dropped, edges trimmed, cut to 80 UTF-16 units); a resulting duplicate per (space, integration) renamed `<base> (n)`, an emptied one minted `Connexion N` (#1786) — **run before deploying the release carrying drizzle `0083`, app container stopped, on a database with `0077`**, only when the header's read-only pre-flight count is not 0; `0083` refuses the boot while a label violates the CHECK                                                                                                                           | prints before/after counts and every label it rewrites (before, after), aborts unless the after count is 0; idempotent. **Not run**: the header's pre-flight read 0 on a production dump 2026-10-08, and beta.66 shipped without it                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 0039 | not applied         | READ-ONLY report: per organization and home space, every agent (draft and `latest` version) declaring integrations with each one's `required` flag, and every ENABLED schedule firing one (`version_override` included) (#1830) — **run before deploying the release where a declared integration is optional unless `required`**; an `optional` one stops refusing runs that lack a connection                                                                                                                                                                                                                                                                                                            | read-only — prints both tables and the totals; exits 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 0040 | not needed          | runs whose `token_usage` `parseTokenUsage` keeps only in part rewritten to what it keeps — undeclared keys and malformed `tiers` bands dropped; a value malformed as a whole (not an object, a counter that is not a non-negative integer) listed and left as is — the read paths serve it as `null` and warn on each read until it is rewritten (#1846) — **one pass after deploying the release that publishes `token_usage` as the strict `TokenUsage` component: dry run, `--apply` only if it lists a run**                                                                                                                                                                                           | each run listed with its value before and after, malformed ones apart, then the totals; exits 1 while a malformed row remains. **Not applied after the beta.67 deploy**: the dry run listed 0 of 5416 runs, so no `--apply`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 0041 | 2026-10-14          | user-owned connections minted by a system or org OAuth client, or by none, widened to org scope (`space_id` NULL, `origin_space_id` the old space, shares kept, a duplicate owner label renamed `<label> (n)`); end users' and space clients' rows left as they are (#1870) — **run in the deploy window carrying drizzle `0086`, after `0044`, app stopped**; `.ts`, dry run by default, `--apply` to commit                                                                                                                                                                                                                                                                                              | rows to widen, then per organization (one transaction each, rolled back on a dry run) the widened/relabeled counts and each relabel; on `--apply`, the rows left to widen, which must be 0 (exit 1 otherwise; earlier organizations stay committed and a re-run widens the rest). **Ran in the beta.67 window**: 156 widened across 15 organizations, 6 relabeled, 0 left                                                                                                                                                                                                                                                                                                                                    |
| 0043 | 2026-10-14          | space-tier auto-provisioned (DCR/CIMD) OAuth clients moved to their org tier: per (integration, auth, issuer) the client of either tier with the most connections, a tie going to the org tier, is the winner; the others are merged into it and a space-tier winner promoted (connections re-pointed and flagged `needs_reconnection`, client deleted) and the key's user-owned rows widened to org scope, each audited `scope_widened` by the `system` actor (#1910) — **run in the deploy window carrying drizzle `0089`, after `0044` and `0041`, app stopped**; `.ts`, dry run by default, `--apply` to commit                                                                                        | per organization (one transaction each, rolled back on a dry run) the promoted, merged, re-pointed and widened counts; on `--apply`, the space-tier auto clients left, which must be 0 (exit 1 otherwise); idempotent, a second run finds nothing to promote. **Ran in the beta.67 window**: 7 promoted, 0 merged, 0 left                                                                                                                                                                                                                                                                                                                                                                                    |
| 0044 | 2026-10-14          | `integration_connections.shared_space_ids` copied into `integration_connection_shares` (`ON CONFLICT DO NOTHING`, each audited `share_added` with `reason: migrated`) and emptied, a missing or other-organization target space skipped and printed, then the shares whose owner no longer reaches their space withdrawn as a live access loss does (#1910) — **run after the migrate service (`appstrate-migrate`) applies drizzle `0089` and BEFORE the app starts**: an app serving `0089` before it runs sees no existing share, so the release refuses to boot while a row still holds an entry; `.ts`, dry run by default, `--apply` to commit                                                       | rows copied, targets skipped (each printed), columns emptied, shares withdrawn and schedules disabled, in one transaction rolled back on a dry run; a second `--apply` inserts nothing. **Ran in the beta.67 window**: 62 copied, 0 skipped; a second `--apply` inserted 0                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0045 | 2026-10-14          | member pins naming the connection a member of the organization made in a space, where they own several connections usable there, exactly one made there and none of the others shared into it: one per agent whose last run by them there recording the integration bound exactly that connection by `fallback_auto` after the others were created, no org default on the integration, no pin of theirs or admin pin on the agent (#1929); each audited `integration.member_pin.upserted` by the `system` actor — **run after `0041` and `0043`, app stopped: a fire answering `must_choose_connection` disables its schedule**; `.ts`, dry run by default, `--apply` to commit                            | Refuses to run while `0041` or `0043` has work left; prints the pins to write and the schedules with no pin, then per organization (one transaction each, rolled back on a dry run) each pin and, listed and not written, each enabled schedule naming no set for an integration its member owns several usable connections of: `binds through the pin` or `no pin: name the set`; on `--apply`, the pins left to write, which must be 0 (exit 1 otherwise); idempotent. **Ran in the beta.67 window**: 0 pins written, 0 schedules `no pin: name the set`                                                                                                                                                   |
| 0047 | not yet             | shares of a connection into a PERSONAL space deleted, each audited `integration.connection.share_removed` by the `system` actor with `reason: personal_space`; the release refuses personal spaces as share targets and their owner already uses their own connections (#2041) — **run after deploying the release carrying drizzle `0099`; it refuses new personal shares, so the app may keep running (PGlite: app stopped)**; `.sql`, `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0047-connection-personal-shares.sql` (PGlite: the same batch on the named data dir)                                                                                                                 | prints `personal_shares_removed`; one transaction; a second run removes 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 0048 | not applied         | `package_shares` folded into `space_packages`: one row per share with no row, `enabled = false` and `shared_by` copied (`ON CONFLICT DO NOTHING`), `shared_by` copied onto existing rows that lack it, a share naming another organization's space skipped and printed, orphan rows (org package outside its home, no same-org share) deleted and printed, then `package_shares` emptied (#2045) — **run after the migrations apply drizzle `0100` and BEFORE the app starts**: an app serving `0100` before it runs loses every package shared and never activated, so the release refuses to boot while `package_shares` holds a row; `.ts`, dry run by default, `--apply` to commit                     | shares and those left to fold, skipped shares and deleted orphan rows (each printed), rows inserted and `shared_by` copied, then per space the placements before (old rule) and after (new rule), which must be equal (rolled back otherwise), then the rows emptied, in one transaction rolled back on a dry run; a second `--apply` writes nothing                                                                                                                                                                                                                                                                                                                                                         |
| 0049 | not yet             | organization icons left as `image:<version>` by drizzle `0097` (a database that applied it before `0101`: staging, never production) set to NULL and the `orgs` bucket emptied, the platform reading neither any more (#2046) — **run in the window, right after `0101`**: a leftover `image:<uuid>` reads as an Iconify id, which every viewer fetches from `api.iconify.design`                                                                                                                                                                                                                                                                                                                          | prints both counts; `--apply` clears the rows in one transaction, deletes the objects, exits 1 unless both read 0 after; a second run finds nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 0050 | not yet             | READ-ONLY report (#2043): the schedules, enabled or not, whose `connection_overrides` name `[]` or a strict subset of the set an admin pin (else an enforced org default) imposes on the integration — each binds the WHOLE imposed set after the deploy — with the override, the imposed set and the imposing layer — **run before deploying the release where an override can no longer narrow an imposed set**; nothing is rewritten, the schedule owner is told; deleted, at tag `v1.0.0-beta.74`: drizzle `0132` renames the table it reads                                                                                                                                                           | read-only — prints the table and the enabled / disabled totals, or `0 schedules — nothing widens.`; exits 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 0051 | not yet             | `is_default` cleared on the auto-provisioned (DCR) OAuth clients still flagged, which no flow or picker reads and which the platform's default bookkeeping no longer skips — **run in the beta.69 window, before the release serves traffic**; deleted, at tag `v1.0.0-beta.74`: script `0069` runs its statement                                                                                                                                                                                                                                                                                                                                                                                          | dry run lists the rows and the count; `--apply` clears them in one transaction, exits 1 unless none is left; a second run finds nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 0052 | not yet             | run read state copied from the run notifications into `run_reads` (drizzle `0103`), and the notifications of runs that did not fail or time out removed — **run once after the deploy; the app may keep running**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | prints copied / removed / named / remaining-without-read-state (must be 0); a second run prints 0 0 0 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 0053 | not yet             | every stored agent manifest carrying `runtime_tools`, or predating `--before` without `@appstrate/platform`, moved to `@appstrate/platform` in one transaction (dependency added and indexed in `package_version_dependencies`, tools = (`runtime_tools` ∩ {log, note, pin}) ∪ {recall_memory, run_history}, open `output.schema` for an agent selecting `output` without one, `runtime_tools` removed), malformed manifests listed and left, exit 1 — **rehearse on a production dump first; run in the release window, app stopped, after the schema migrations, before the app serves traffic**; `.ts`, `--before <RFC 3339 instant>` required, dry run by default, `--apply` to write                  | prints the mode and the target database, then per store rewritten / of which `output.schema` added / malformed and left / after: carrying `runtime_tools` / after: before `--before` without `@appstrate/platform` — how many manifests still carry `runtime_tools` and how many written before `--before` still lack the dependency: each is one of those listed; a second run rewrites 0                                                                                                                                                                                                                                                                                                                   |
| 0054 | not yet             | `mcp-server` packages folded into the local integrations that ran them (server block, tools, `_meta`, payload files, `user_config` bridge → `delivery.env`), `dependencies.mcp_servers` dropped, every `mcp-server` package deleted (#2220) — **run in the deploy window, app stopped, BEFORE the migrations** (drizzle `0106` drops the `mcp-server` enum label and fails while a row of that type remains); also removes stored `mcp-servers:*` grants                                                                                                                                                                                                                                                   | dry run lists the `mcp-server` packages, the integrations folded, the `note` / `UNFOLDED` lines and the storage target; `--apply` refuses (exit 1, nothing written) on any `UNFOLDED` line, else commits in one transaction after verifying none is left; a second run finds nothing                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 0055 | not yet             | chat `read_file` / `read_resource` calls on an `appfile://` persisted before #2280 (the file's text, or its bytes as a base64 resource) rewritten as the receipt the chat now persists (`{ uri, mimeType?, size?, note }`, no content); receipts, platform metadata and `skill://` reads untouched — model replay keeps only the file reference — **superseded by `0074`**, which applies it to every row it converts (the old thread is read by no route any more): an install that runs `0074` need not run it                                                                                                                                                                                           | dry run prints the messages and file reads to rewrite; `--apply` rewrites them in one transaction, exits 1 unless none is left; a second run finds nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0056 | not yet             | refresh tokens marked by an administrative revocation (`revoked IS NOT NULL AND rotated_at IS NULL`: member exit, password change, `0019`, `/oauth2/revoke`, sign-out of non-`offline_access` tokens) deleted, access tokens through the `refresh_id` cascade, rotated-out rows kept (#2325) — **run once after the release that deletes instead of marking; the app may keep running**                                                                                                                                                                                                                                                                                                                    | prints marked_to_delete / rotated_kept / live_kept, deleted, and left (must be 0); a second run deletes 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 0057 | not yet             | Repair a run notification’s space where its organization, run and recipient agree, before copying recipient read state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | On an isolated beta.68 restore with one deliberately incorrect space, the preflight went from 1 to 0 and the recipient read marker survived 0113 and 0052 on PostgreSQL 16.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 0058 | 2026-11-29          | `model_provider_credentials.needs_reconnection` set to `true` on the credentials whose blob is flagged and whose column (added by drizzle `0114`, defaulting to `false`) is not, since the blob's flag is no longer read (#2411, #2437) — **run after drizzle `0114` and BEFORE the app starts**: run before upgrading past the floor `v1.0.0-beta.74`, nothing checks it at boot; `.ts`, dry run by default, `--apply` to write                                                                                                                                                                                                                                                                           | dry run lists the rows and the three counts; `--apply` flags them in one transaction, exits 1 unless none is left; an unreadable blob is listed and left; a second run finds nothing. **Ran in the beta.72 window**: 14 credentials flagged                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 0059 | 2026-11-29          | organization packages in a personal space with no offer to the organization: an enabled integration kept by an `available` offer (audited `package.offered_to_org`), every other row deleted with its enabled schedules disabled `package_removed` (audited `package.unshared`), then the `package_shared` notifications deleted and `notifications_type_valid` validated (#2428) — ran after drizzle `0117`, before the app started (beta.74's boot guard); deleted, at tag `v1.0.0-beta.74`                                                                                                                                                                                                              | offers created, rows kept by an offer, rows deleted and schedules disabled (each printed), notifications deleted, in one transaction rolled back on a dry run; a second `--apply` writes nothing. **Ran in the beta.72 window**: 7 rows and 2 notifications (the split by kind was not recorded)                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0060 | 2026-11-29          | `org_settings.personal_space_role` (a preset key) moved into `organizations.personal_space_preset_role`, then the key removed (#2437) — **run after drizzle `0118` and BEFORE the app starts**: run before upgrading past the floor `v1.0.0-beta.74`, nothing checks it at boot; `.ts`, dry run by default, `--apply` to write                                                                                                                                                                                                                                                                                                                                                                             | each organization printed with the column's new value, in one transaction rolled back on a dry run; a second `--apply` writes nothing. **Ran in the beta.72 window**: 0 organizations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0061 | not yet             | stored chat tool parts brought to the current stamps: `output.actedSpaceIds` moved into `resultProviderMetadata.appstrate.actedSpaceIds` (merged, never overwriting), and the trailing `[turn budget]` text block of a tool result given its `_meta` marker (`turnBudgetNoteBlock`) — **display only, not a boot guard**: until it has run an old conversation loses the space badge of its calls and shows the budget note text in old results; `.ts`, dry run by default, `--apply` to commit — **superseded by `0074`**, which applies it to every row it converts: an install that runs `0074` need not run it                                                                                         | dry run prints `messages scanned`, `parts rewritten (actedSpaceIds)`, `dropped (malformed actedSpaceIds)`, `blocks marked (turn budget)` and `rows changed`; `--apply` commits per page, exits 1 unless none is left; a second run finds nothing. Counts unmeasured: rehearse on a restored dump                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0062 | 2026-11-29          | every model connection and organization model joined to a model configuration, duplicates merged, `personal_model_credentials` removed (#2451) — **run after drizzle `0119`, BEFORE the app starts** (boot guard); dry run by default                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | per-organization report; `--apply` exits 1 unless none is left. **Ran in the beta.72 window**: 23 connection changes; 5 models without a connection, left unpinned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 0063 | 2026-12-04          | `auths.<key>.default_scopes` renamed to `required_scopes` in the draft and the published manifests of every organization integration (#2499) — run after drizzle `0121`, before upgrading past the floor `v1.0.0-beta.74`; nothing checks it at boot now; dry run by default, `--apply` to write                                                                                                                                                                                                                                                                                                                                                                                                           | the dry run lists the rows per store; a second `--apply` rewrites none. **Ran in the beta.74 window**: 43 published versions and 28 drafts rewritten; a second `--apply` rewrote none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0064 | 2026-12-04          | connections pinned to a `SYSTEM_INTEGRATIONS` client id flagged `needs_reconnection` (cause `unrefreshable`): a platform client is used through the row that adopts it, so that id names no client any more (#2505) — **run after drizzle `0122`, before upgrading past the floor `v1.0.0-beta.74`**: beta.74 refused to boot while one was unflagged; nothing checks it at boot now; `.ts`, dry run by default, `--apply` to write                                                                                                                                                                                                                                                                        | each connection printed with its integration and the platform client id, in one transaction rolled back on a dry run; a second `--apply` writes nothing. **Ran in the beta.74 window**: 29 connections flagged; a second `--apply` flagged none                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 0065 | 2026-12-04          | every OAuth client default made explicit: flagged space clients and the old oldest-client fallbacks become choices in `space_packages.oauth_client_defaults` (a space where the integration is not placed gets none, counted), an org tier with manual clients and none flagged flags its oldest, space flags are cleared — ran after drizzle `0125` (beta.74's boot guard); drizzle `0128` refuses to apply while a space-tier client still carries the default flag; deleted, at tag `v1.0.0-beta.74`                                                                                                                                                                                                    | every choice, org flag and unwritten choice printed, in one transaction rolled back on a dry run; a second `--apply` writes nothing. **Ran in the beta.74 window**: 41 choices from flags, 7 by the fallback, 6 placement rows written, 41 space flags cleared; a second `--apply` wrote nothing                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0066 | not yet             | the `display_name` key of an `integration_tools_review` notice's payload renamed `integration_name`, the key the other integration notices use (#2562) — **display only, not a boot guard**: run AFTER the release; until it has run, such a notice shows the integration's package id; `.sql`, idempotent                                                                                                                                                                                                                                                                                                                                                                                                 | prints the count renamed; a second run renames none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 0067 | not yet             | stored chat messages brought to the typed resume (#2562): the resume sentinel of a user message becomes `metadata.appstrate.resume` — **display only, not a boot guard**: until it has run, an old conversation shows the sentinel text instead of its resume notice; `.ts`, dry run by default, `--apply` to write — **superseded by `0074`**, which applies it to every row it converts: an install that runs `0074` need not run it                                                                                                                                                                                                                                                                     | dry run prints the counts; `--apply` commits per page and exits 1 unless none is left; a second run finds nothing                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 0068 | not yet             | `connection_request_recipients.fulfilled_at` stored for the recipients a connection already covered before the column existed, through `settleRecipients` (`apps/api/src/services/connection-requests.ts`) for every organization with connection requests — **display and scope-set deletion only, not a boot guard**: run AFTER the release, the platform may keep running; until it has run, covered recipients read `pending` and their scope set cannot be deleted; `.ts`, dry run by default, `--apply` to write                                                                                                                                                                                     | dry run prints the organizations and the recipients without `fulfilled_at`; `--apply` prints how many were settled and how many remain (not covered); a second run settles none. Counts unmeasured: rehearse on a restored dump                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 0069 | 2026-12-10          | Prepares the space reach (#2569, #2578) — ran with the release's image, app stopped, before drizzle `0128`, which refuses to apply until it has; deleted, at tag `v1.0.0-beta.75`; "Detail — prepare the space reach" below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | printed per step (same Detail). **Ran in the beta.75 window**: 4 `available` offers turned `on_by_default`, 46 switched-off rows written, 68 connections widened to the organization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 0070 | 2026-12-10          | Settles the space reach (#2569) — ran after drizzle `0128`, before the app started (beta.75's boot guard); drizzle `0134` drops `integration_oauth_clients.space_id` and refuses to apply while a client still holds a former space tier; deleted, at tag `v1.0.0-beta.75`; "Detail — settle the space reach" below                                                                                                                                                                                                                                                                                                                                                                                        | printed per step (same Detail). **Ran in the beta.75 window**: 2 explicit placements turned offer rows, 24 shares deleted, 49 space-tier clients settled (0 in a personal space), 0 rows left                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 0071 | not yet             | every stored agent manifest (published `package_versions.manifest` and `packages.draft_manifest`, inline-run shadows excluded) declares `@appstrate/sandbox`, required (#2646): a run has the terminal and file tools only when its agent declares it — **boot guard**: the release refuses to serve until it has run; run in the window, after the migrations; `.ts`, dry run by default, `--apply` to write; "Detail — declare the sandbox on every stored agent" below                                                                                                                                                                                                                                  | dry run prints per organization and store what it rewrites and the malformed manifests it leaves; `--apply` commits in one transaction and exits 1 unless the boot guard's count is then 0; a second run writes nothing. Rows: UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 0072 | not yet             | the run link of a stored chat run notice moved to the Work frame's address (#2652): `/agents/<package>/runs/<run>[?enterSpace=<space>]` becomes `/o/<org id>/s/<space>/agents/<package>/runs/<run>` — **display only, not a boot guard**: run AFTER the release; until it has run, such a link opens the not-found page; `.ts`, dry run by default, `--apply` to write — **superseded by `0074`**, which applies it to every row it converts: an install that runs `0074` need not run it                                                                                                                                                                                                                  | dry run prints the counts, notices whose run is gone included (left as is); `--apply` commits per page and exits 1 unless none is left; a second run finds nothing. Rows: UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 0073 | not yet             | the organization alone approves an integration's tools (#2695): every space tool approval (`integration_tool_approvals.space_id IS NOT NULL`) deleted, its tool waiting for the organization's review (fail closed), and the unread `integration_tools_review` notices repeating another of the same recipient and integration deleted, the newest kept (an unread notice of a user who no longer decides is kept: it opens a read-only tab) — **run in the window, app stopped, BEFORE the migrations**: drizzle `0135` drops the column it reads and refuses to apply while either row remains, naming this script; `.ts`, not a boot guard (it runs before the migrations)                              | dry run prints both counts; `--apply` deletes both in one transaction, exits 1 unless none is left; a second run finds nothing. Rows: UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0074 | not yet             | every conversation stored as `chat_messages` converted to transcript entries (#2715), each entry dated by its message, its read watermarks rewritten to entry ids; `run_logs` kept (nothing reads it, the next release drops it); the rewrites of `0055`, `0061`, `0067` and `0072` applied on the way — **boot guard**, opened by drizzle `0136`; `.ts`; "Detail — one transcript" below                                                                                                                                                                                                                                                                                                                  | dry run converts, validates and writes, then rolls every batch back: it prints the counts, the conversations that lose a part (truncated or dropped) and the unconvertible ones; `--apply` commits per batch (`--batch-size`, 100 conversations), exits 1 unless the boot guard's count is then 0; re-run to resume, a second run writes nothing. Rows: UNMEASURED                                                                                                                                                                                                                                                                                                                                           |
| 0075 | not yet             | the run proxy selection retired (#2666): `org_proxies` deleted, `organizations.default_proxy_id`, `org_package_settings.proxy_id`, `space_packages.proxy_id` and `package_schedules.proxy_id_override` set NULL, `proxies:read\|write\|delete` removed from the permission-bearing columns, the `url` removed from the `after` of `proxy.created` / `proxy.updated` audit events — **run after the release's migrations, BEFORE the app starts** (boot guard); the release drops nothing, the follow-up release drops the table and columns; `.ts`, dry run (read-only audit, also on the live previous release) by default, `--apply` (app stopped) to write                                              | dry run lists, per organization, custom proxies, default pointer, selections and schedule overrides (enabled ones flagged), grants, audit urls, and the instance's `SYSTEM_PROXIES` / `PROXY_URL` (never a URL or credential); exits 1 while anything `--apply` would change or `SYSTEM_PROXIES` is left, or on an unusable `PROXY_URL`; `--apply` exits 0 once nothing is left in the database; a second run matches nothing. Rows: UNMEASURED                                                                                                                                                                                                                                                              |

## Detail — `default_scopes` becomes `required_scopes` (script `0063`)

Nothing reads `auths.<key>.default_scopes` (#2499): the scopes every connection requests are the
auth's `required_scopes`. `0063` renames the key in `packages.draft_manifest` and
`package_versions.manifest` of every organization integration, so each connection keeps requesting
what it requested. System packages ship migrated and are skipped.

`set -a && . ./.env && set +a && bun scripts/migration/0063-rename-default-scopes.ts` is the dry
run (rolled back; it lists the rows it would rewrite); `--apply` commits, in one transaction. Run
it after the image is installed and BEFORE the app starts, before upgrading past the floor
`v1.0.0-beta.74`; nothing checks it at boot.

- The list is added to the `required_scopes` the auth already declares, if any; a `default_scopes`
  that is empty or not a list is dropped.
- A rewritten draft's `lock_version` is incremented, so an editor tab opened before the window
  saves against a stale `If-Match` and is refused.
- The archive of a published version is not rewritten: restore and fork read
  `package_versions.manifest`. An archive exported before this release and imported again stores
  the key, which nothing reads.
- Re-running it is a no-op.

A connection requested for no agent keeps asking for what it asked. What an AGENT requires
changes with the release, script or not: an agent selecting `tools: "*"` requires the scopes of
every `tools_policy` entry (it required the auth's `default_scopes`), and an agent inheriting
`default_tools` requires those tools' scopes (it required none). A connection that covered such an
agent may answer `insufficient_scopes` at its next run; reconnecting it with the scopes the
refusal names clears it. To narrow consent, move the scopes that only some tools need from
`required_scopes` to `tools_policy.<tool>.required_scopes.<auth>` (`tools_policy.api_call…` for an
`api_call`), and publish a new version.

## Detail — Connections minted by a platform client flagged for reconnection (script `0064`, drizzle `0122`)

**Run after drizzle `0122` has applied, before upgrading past the floor `v1.0.0-beta.74`: beta.74
refused to boot while a connection was pending; nothing checks it at boot now.** A client declared in `SYSTEM_INTEGRATIONS` is no
longer used on its own (#2505): an administrator adopts it by registering an OAuth client that
references it, and the connections it mints are pinned to that row. A connection minted before is
pinned to the platform client's id, which names no client any more: its refresh cannot resolve.

`0064` sets `needs_reconnection = true` (cause `unrefreshable`) on every unflagged connection whose
`client_ref` is neither a client row's UUID nor a client metadata document's URL. Tokens,
`client_ref` and `updated_at` are left alone. One transaction, dry run by default (each connection
is printed with its integration and the platform client id), `--apply` commits, a second `--apply`
writes nothing.

`set -a && . ./.env && set +a && bun scripts/migration/0064-flag-system-client-connections.ts [--apply]`;
under PGlite, the database named and the app stopped (`lib/database-target.ts`).

What it does not do: it activates no integration and adopts no client. After the release, an
integration named in `SYSTEM_INTEGRATIONS` is inactive in every space that holds no row for it, and
its platform client mints nothing until an administrator adopts it (integration page, "Register an
OAuth client"). Each flagged connection is then reconnected once by its owner, which pins it to the
adopting row. The script writes the flag directly: no `credential.needs_reconnection` webhook, notice
or audit entry tells the owners, so tell them from the dry run's list. Before the release, count on a replica the connections the dry run lists and check
that every `SYSTEM_INTEGRATIONS` entry declares at least one client (an entry without one is
refused at boot).

Rollback: restore the backup. Without one, before starting the previous release, delete the clients
adopted since (`integration_oauth_clients` rows with a `system_client_ref`: that release would read
them as clients with an empty `client_id`) and set `needs_reconnection` back to `false` (cause and
date to NULL) on the listed ids.

## Detail — Tool-review notices name their integration like the others (script `0066`)

The payload of an `integration_tools_review` notice named its integration `display_name`; the
release writes and reads `integration_name` only. One transaction (`lock_timeout` 3s), one
sequential scan of `notifications`:
`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0066-integration-tools-review-notice-name.sql`.

Rollback: none needed; the previous release reads `display_name` and would show the package id.

## Detail — Chat resume turns brought to the typed resume (script `0067`)

A connect card resumed the conversation with a user message whose text started with a sentinel
(`U+2063appstrate:integration-connected…`) followed by JSON; the resume is now
`metadata.appstrate.resume` (`appstrateResumeSchema`, `@appstrate/core/chat-turn-metadata`) and the
text is the instruction alone. The reader keeps no compatibility read.

`0067` rewrites `chat_messages.content` only, with the run shape of `0061`: each page of 100 rows
is selected `FOR UPDATE` and committed in its own transaction, so an interrupted run is re-run to
resume. An unreadable sentinel yields an empty `resume`, and a `resume` already present is kept.
`set -a && . ./.env && set +a && bun scripts/migration/0067-chat-resume-metadata.ts [--apply]`.
Rows: UNMEASURED; rehearse on a restored dump.

Rollback: restore the `pg_dump`; the previous release reads only the old shapes.

## Detail — Connection request recipients settled (script `0068`)

`connection_request_recipients.fulfilled_at` is set once one of the recipient's connections covers
the request; recipients covered before the column existed hold NULL. `0068` calls
`settleRecipients({ orgId })` for each organization that has connection requests, which writes
`fulfilled_at` (and reads the notice) only on covered recipients, one transaction per recipient.
`set -a && . ./.env && set +a && bun scripts/migration/0068-settle-connection-request-recipients.ts [--apply]`.

Rollback: none needed; `fulfilled_at` is derivable again by a re-run.

## Detail — prepare the space reach (script `0069`, deleted, at tag `v1.0.0-beta.75`; drizzle `0128`)

Beta.74's `available` offer mode has no image under the offer reach (#2569), and drizzle `0128`
allows one adoption of a platform client per organization (#2578), where beta.74 allowed one per
tier (the organization and each space); and beta.74 kept in its space a user's connection made
through a space's own client, which the release scopes to the organization and reads as a
delegated row once script `0070` has turned that client's tier into reach; and an
auto-provisioned client still flagged default (script `0051`'s leftover) would hold the
organization's default slot `0128` rebuilds. `0128` raises on each. Beta.74's journal ends at `0125`. A refused `0128` leaves
a PostgreSQL database at `0125` (drizzle applies the pending migrations in one transaction), but an
embedded (PGlite) database at `0127`: it applies one transaction per file, so `0126` and `0127` are
committed. On either, run `0069` with the release's image, then boot again; never restart beta.74 on an
embedded database, which `0126` and `0127` already reshaped. **Run this script with the release's
image or checkout, against the database still at `0125`, BEFORE the migrations** (beta.74's image
does not carry it):

1. Stop the app and `pg_dump` the database.
2. `set -a && . ./.env && set +a && bun scripts/migration/0069-prepare-space-reach.ts` (the code
   is at tag `v1.0.0-beta.75`) is the dry run; `--apply` commits, and a second `--apply` writes nothing. It refuses to run with neither
   `DATABASE_URL` nor `PGLITE_DATA_DIR` set. On a database already past `0128` it prints that and
   writes nothing. Below the upgrade floor (a space-tier auto-provisioned or default client left,
   beta.74's `0043` and `0065` not run) it refuses first and writes nothing, as `0128` does.
3. Apply the migrations (`0126` to `0131`), then run `0070` (below) before the app serves.

In one transaction it:

- writes a switched-off row (`enabled = false`) in every space where beta.74 ran an `available`
  offer's package off with no row, then turns each `available` offer `on_by_default`, audited by
  the `system` actor as `package.offer_mode_changed` (beta.74's name for a change of the `mode`
  `0128` maps; the release writes `package.access_changed`) with `after.switchedOffSpaceIds`;
- merges every group of adoptions of one platform client in one organization, whatever their
  tiers, into one: the organization's adoption if the group has it, otherwise the lowest id, which
  is widened to the organization (`space_id` NULL; audited `integration.oauth_client.access_changed`,
  `after.reason: upgrade_merged_adoptions`): an adoption is never deleted without one that reaches
  where it did. Each other adoption's connections are re-pointed and otherwise left as they are
  (all name the same platform registration, so their refresh tokens stay valid), every space
  choice naming it names the kept one, and it is deleted, audited `integration.oauth_client.merged`
  (`before.spaceId`, `after.keptClientId`). Both events are the `system` actor's, in the
  integration's home (the organization's for an integration with none); a personal former space is
  named there by its owner (`before: { spaceId: null, spaceOwnerUserId }`), never by its id;
- then widens to the organization each user's connection scoped to the space whose own client
  minted it, as beta.74's `0041` did: `space_id` NULL, `origin_space_id` that space, shares kept,
  and a label the owner already holds at organization scope renamed `<label> (n)`, audited by the
  `system` actor as the release's `integration.connection.access_changed` in the organization
  (`before` and `after` naming the scope and the label, `after.reason:
upgrade_former_space_client`). A row delegated in the user's name cannot be told apart and is
  widened too: after `0070` its client reaches that space and its integration's home (a personal
  space only by derivation: `0070` lists those clients), so the row serves where it did, and follows the client like any member
  connection once an administrator widens it. End users' rows keep their space, and so do the rows
  the merge above re-pointed to the kept adoption, which reaches every space;
- clears `is_default` (and bumps `updated_at`) on every auto-provisioned client still flagged, the
  one statement of beta.74's `0051`; no flow or picker reads that flag.

Beta.74 serves the result of the first two steps, and of the last, as before, so a failed migration after this
script can be answered by restarting beta.74. Beta.74 scopes a row by its tier, so it serves a
widened row to its owner in every space, but it resolves the row's client at the organization's
tier, where a space client is not: it cannot refresh the row, which needs reconnecting once its
token expires. Every existing space keeps its answer. A space created after the upgrade gets
the package of a former `available` offer active, as every `on_by_default` offer did under beta.74:
a new team space, and the personal space of a new member (for example a system integration kept
through an `available` offer).

The switched-off rows written in team spaces are offer rows for an organization package. If an
admin later turns the team axis off, the server deletes them unless the `space_ids` of that `PUT`
names their spaces (the dashboard ticks the spaces the axis reached); a named one becomes a
switched-off explicit placement attributed to that admin, listed in its team space's library. For
a system package they are explicit placements (`placed_by_offer = false`) from the start.

A deployment running data scripts unattended (`MIGRATIONS_DATA_SCRIPTS=apply-disposable-data`)
cannot run this one: that service starts after the migrations, which fail first. A looping staging
is repaired by running `0069` with the new image, then restarting; or reset the database.

Rollback: restore the `pg_dump`. Without one, before `0128`: delete the rows listed in
`after.switchedOffSpaceIds` and set the offer back to `available`; put a widened connection back
from its audit event (`space_id` and `label` from `before`, `origin_space_id` NULL), and a widened
adoption likewise (`space_id` from `before`); a merge is not undone (the space adoption is
deleted), nor is a cleared flag (nothing read it). After `0128`,
restore the dump.

## Detail — settle the space reach (script `0070`, deleted, at tag `v1.0.0-beta.75`; drizzle `0128`)

**Ran after beta.75's migrations (through `0131`) had applied, before the platform served: beta.75
refused to boot while any of the rows below was left (the `0070` entry of `PENDING_DATA_SCRIPTS`,
deleted since). Sequence: migrate, boot refused by the guard, run the script, restart.**

`0128` gives every offer and every `share_all_spaces` connection the team axis (`all_team_spaces`),
which leaves no team space chosen one by one, and every OAuth client every space, keeping a
space-tier client's `space_id`, which the release does not read: until this script runs, a client
that served one space reaches every space. In one transaction:

- each explicit placement (`placed_by_offer = false`) of an offered organization package in a team
  space other than its home, where the offer's team axis is on, becomes an offer row:
  `placed_by_offer = true`, `shared_by` NULL, `enabled`, settings and schedules kept. Beta.74 wrote
  exactly such a row when a space the offer reached switched the package. A system package keeps
  its explicit team rows (the release never writes them as offer rows);
- every team-space share of a connection with `all_team_spaces` is deleted: beta.74 copied the flag
  into one share per team space (`ON CONFLICT DO NOTHING`, no author, no origin), so a share made
  before the flag cannot be told apart from a copy, and the axis still serves every one of those
  spaces. A connection with the axis off keeps its shares;
- each package and each connection is audited by the `system` actor as the release does when the
  axis empties the chosen list (`package.access_changed` in the package's home,
  `integration.connection.access_changed` in the organization), `before.spaceIds` the spaces no
  longer chosen, `after.leftSpaceIds` and `after.enteredSpaceIds` empty,
  `after.reason: upgrade_axis_covers_team_spaces`.

And for each OAuth client whose `space_id` names a space X (its former tier), still in the same
transaction, it clears `all_team_spaces`, sets `space_id` NULL, and keeps X reached: nothing to add
when X is its integration's home (`packages.home_space_id`, reached implicitly); X a chosen space when
it is another team space; nothing when X is a personal space, which reaches the client only by
derivation from its owner's team spaces: the dry run lists each such client (id, integration, auth,
X) to widen or delete. Settled, the client reaches its integration's home (none for a system
integration), which the former tier did not serve when X is another space. Audited by the `system`
actor in the integration's home (the organization's for a system integration) as
`integration.oauth_client.access_changed`, `before.spaceId` X (a personal X is named by its owner,
`before: { spaceId: null, spaceOwnerUserId }`), `after.reason: upgrade_former_space_tier`,
`after.enteredSpaceIds` the home when it is not X, and as `integration.oauth_client.space_entered` in it.
Drizzle `0134` drops `integration_oauth_clients.space_id`, and refuses to apply while a row still
names a space there, naming `0070` at tag `v1.0.0-beta.75`; beta.75's boot guard (the `0070` entry
of `PENDING_DATA_SCRIPTS`) went with it.

Every team space keeps the default client it connects through (its own choice, else the organization
default, both untouched and still reaching it), and so does a personal space whose client still
reaches it by derivation; a space that had none may now resolve through the
single client reaching it.

Governance follows: a former space-tier client is governed afterwards by its integration's
governor, `integrations:configure` in the integration's home (`org-integrations:configure` for a
system integration), not by whoever governed its former space.

`set -a && . ./.env && set +a && bun scripts/migration/0070-settle-space-reach.ts [--apply]` (the
code is at tag `v1.0.0-beta.75`);
under PGlite, the database named and the app stopped (`lib/database-target.ts`). It prints what each
step wrote; `--apply` exits 1 unless the boot guard's count (the `0070` entry of
`PENDING_DATA_SCRIPTS`) is then 0, and a second `--apply` writes nothing.

Rollback: restore the `pg_dump` taken before the migrations. `0128` is one-way: beta.74 cannot read
the schema it leaves, whether this script has run or not.

## Detail — Chat run notice links moved to the Work frame (script `0072`)

A run that finished after the chat turn that launched it posted a notice into the transcript
(`chat_messages`, message id `run_notice_<runId>`, one assistant text part) linking the run's page
at `/agents/<@scope/name>/runs/<runId>`, optionally followed by `?enterSpace=<spc_…>`. The
dashboard's addresses moved to frames (#2652); for one release a former address opens its page in
the reader's LAST organization, which is not the run's when the reader belongs to several. The run's
page is `/o/<orgId>/s/<spaceId>/agents/<@scope/name>/runs/<runId>` (`runPath`,
`@appstrate/core/dashboard-addresses`): a stored link names the organization by id, which a rename
of its slug does not break, and the dashboard shows the slug.

`0072` rewrites that link only, in `chat_messages.content`, with the run shape of `0067`: each page
of 100 rows is selected `FOR UPDATE` and committed in its own transaction, so an interrupted run is
re-run to resume. That departs from rule 2 (« One transaction ») on purpose, as `0061` and `0067`
do: the rows are live transcripts and the script runs after the release, with the app serving, so
one transaction would hold a lock on every notice for the whole run; each page is idempotent, so a
failure leaves whole pages rewritten and nothing half-done. The organization is the session's;
the space is the link's `enterSpace`,
else the run's own (`runs.space_id`). Only the exact opening the retired `runNoticeText` wrote is
matched, its run id equal to the message id's, so a link a model wrote is never touched. A notice
whose run no longer exists keeps its link and is counted as left as is.
`set -a && . ./.env && set +a && bun scripts/migration/0072-chat-run-notice-links.ts [--apply]`.
Rows: UNMEASURED; rehearse on a restored dump.

Rollback: restore the `pg_dump`; the previous release reads only the former addresses.

## Detail — Tool approvals at the organization alone (script `0073`, drizzle `0135`)

The organization alone approves an integration's tools (#2695). Drizzle `0135` drops
`integration_tool_approvals.space_id` and rebuilds the one-unread-notice index of
`integration_tools_review` without the space. It refuses first, applying nothing, while a space
approval (`space_id IS NOT NULL`) remains, or two unread review notices of one recipient for the
same integration. `0073` deletes both in one transaction: a space approval's tool waits for the
organization's review (fail closed; the organization's own approvals are untouched), and of the
repeated notices the newest is kept. Its dry run prints both counts; a database where both are 0
needs no `--apply`.

**Run it with the release's image or checkout, the app stopped, BEFORE the migrations**: the
previous release's image does not carry it, and `0135` drops the column it reads.

1. Stop the app and `pg_dump` the database.
2. Run the dry run, read the two counts, then run it with `--apply` (it exits 1 unless none is
   left; a second run finds nothing):
   - Compose (`examples/self-hosting/`), with the release's `docker-compose.yml` and `.env` in
     place: `docker compose stop appstrate`, then
     `docker compose run --rm --no-deps appstrate bun scripts/migration/0073-org-tool-approvals.ts`, then the same
     command with `--apply`.
   - Checkout: `set -a && . ./.env && set +a && bun scripts/migration/0073-org-tool-approvals.ts [--apply]`.
   - `deploy/` (Coolify) and the embedded database: "Where each command runs" above.
3. Apply the migrations and start: `docker compose up -d` (the `migrate` service, then the
   platform), or start a platform that migrates at boot.

Until `0073` has run, the migrations fail with:

`<n> space tool approval(s) and <n> duplicate unread tool review notice(s) remain: run scripts/migration/0073-org-tool-approvals.ts --apply with this release (app stopped), then migrate again`

A PostgreSQL database then stays at `0134`: drizzle applies the pending migrations in one
transaction. On Compose, `docker compose up -d` exits 1 on
`service "migrate" didn't complete successfully: exit 1` and the message is in
`docker compose logs migrate`, after the statement the error quotes. By then Compose has replaced
the previous release's platform container with one it has not started (seen on Compose 2.35), so
the platform is down until steps 2 and 3 are done.

`appstrate install` reads that refusal when the `docker compose up -d` of an upgrade fails, from
what the `migrate` container printed since it last started. It recognises any migration's refusal
worded `run scripts/migration/<script>.ts --apply with this release`: it keeps the new
`docker-compose.yml` and `.env`, stops the `appstrate` service, prints the commands of steps 2 and
3 with its project name, and exits non-zero. Any other failure, a refusal that names a script at
an earlier release's tag included, restores the previous files as before.

Rows: UNMEASURED; rehearse on a restored dump.

Rollback: restore the `pg_dump`. `0135` is one-way at boot (the beta.76 image reads
`integration_tool_approvals.space_id`), and what `0073` deleted is not rebuilt.

## Detail — drizzle 0132 to 0134 (no data script)

None of the three needs a script: boot applies them. Take the `pg_dump` before the deploy all the
same, because two of them are one-way.

| Migration | What it does                                                                                                                                                                                                | Rollback                                                                                                                                                                                                    |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0132`    | Creates `org_integration_pins` and `org_integration_defaults`, the organization's level that team spaces inherit (#2653), and renames `integration_org_defaults` to `space_integration_defaults`. DDL only. | **One-way at boot**: the beta.75 image reads `integration_org_defaults` by name, so every space default read fails after the rename. Restore the `pg_dump`. SQL or BI reading the old name must be updated. |
| `0133`    | Adds the nullable `integration_connections.reconnected_at` (#2673). No backfill: `NULL` means no reconnection was recorded.                                                                                 | Reversible: an older image ignores the column.                                                                                                                                                              |
| `0134`    | Drops `integration_oauth_clients.space_id` and its foreign key. Refuses first, naming `0070` at tag `v1.0.0-beta.75`, while a client still holds a space.                                                   | **One-way at boot**: the beta.75 image reads the column. Restore the `pg_dump`.                                                                                                                             |

## Detail — declare the sandbox on every stored agent (script `0071`)

**Run before the platform first serves on this release (after the release's migration `0135`,
which touches no table this script reads): the release refuses to boot while a manifest below is left (the `0071` entry
of `PENDING_DATA_SCRIPTS`, named "on upgrading to this release"). Sequence: start the release (it
refuses), run the script, restart.** Staging applies it unattended.

A run now receives the terminal and file tools (`bash`, `read`, `write`, `edit`, `grep`, `find`,
`ls`) and a workspace only when its agent declares the `@appstrate/sandbox` system integration
(#2646). Every agent written before this release had them without declaring anything, and nothing
in a manifest tells which of them uses them, so each one declares it, required. In one transaction,
each agent manifest (the package's `type` is `agent`; an inline run's shadow, `ephemeral`, is
none) of `package_versions.manifest` and `packages.draft_manifest` not declaring
`@appstrate/sandbox` with `required: true`:

- gains `dependencies.integrations."@appstrate/sandbox"` = `^1.0.0` (a string range already there
  is kept) and `integrations_configuration."@appstrate/sandbox".required` = `true` (the entry's
  other keys kept, a `required: false` turned to `true`);
- a version also gains its `package_version_dependencies` row; a draft's `lock_version` is
  incremented (an editor tab opened before the window is refused on save instead of writing the
  old manifest back), its `updated_at` left alone.

The window is read from the database, not given (`0053` took a `--before` date): it is open while
the sandbox system package has no `packages` row, and the release's first serving boot writes that
row (`syncSystemPackagesToDb`, after the guard). No timestamp marks it: a draft settled against its
latest version (`settleDraftAgainstLatest`) or a version whose content is replaced
(`replaceVersionContent`) keeps an older one. Once the row exists, the guard and the script count
and rewrite nothing, whatever is saved, imported or published afterwards: an agent without the
sandbox is then an author's choice. Each write is one organization's rows (system agents are their
own group), and the script prints per organization and store what it rewrites.

If that boot's system-package sync fails for the sandbox, the window stays open. The sync is not
all-or-nothing: each package's upsert catches its own failure (`Failed to sync canonical system
package`, `services/system-packages.ts`), and `bootServing` only logs a failure of the whole pass
(`Could not sync system packages`), so the platform serves with every other system package. Every
agent saved meanwhile without the sandbox then counts as pending, and the next boot refuses. The
operator fixes the sync's cause from that log line, and runs the script again before restarting,
knowing it also declares the sandbox on the agents written meanwhile (their authors can remove it
once the platform has served).

What the rewrite does not change:

- A rewritten published version's stored archive is unchanged (published bytes are immutable), so
  the `manifest.json` the version's file explorer shows does not declare the sandbox, while the
  version runs with its `manifest` column, which does.
- An export of such a version carries the column's manifest, so its `manifest.json` is rewritten
  and its `signature.sig` dropped (`withCatalogManifest`, `services/bundle-assembly.ts`): an
  importer with `AFPS_SIGNATURE_POLICY=required` refuses it, and importing it into an instance
  that already holds the same version answers `integrity_mismatch`.
- Agents created on the previous release during a rollback are not rewritten at the re-upgrade
  when that release ran on this database rather than on the restored dump: the sandbox row the
  first upgrade wrote is still there, so the window stays closed. Restoring the dump (below) removes
  the row, and the re-upgrade rewrites them like any other.

Malformed: a manifest that is not an object (JSON `null`, an array) or whose `dependencies`,
`dependencies.integrations`, `integrations_configuration` or `"@appstrate/sandbox"` entry is
present but not an object is listed by organization and package and left untouched; it keeps the
boot refused. Fix it by hand, then re-run. A package with no draft (a NULL `draft_manifest`) has no
manifest there and is neither counted nor written.

`set -a && . ./.env && set +a && bun scripts/migration/0071-declare-sandbox.ts [--apply]`;
under PGlite, the database named and the app stopped (`lib/database-target.ts`). `--apply` exits 1
unless the boot guard's count is then 0, and a second `--apply` writes nothing. Counts unmeasured:
rehearse on a restored production dump and record them in the Log.

Rollback: restore the `pg_dump`. Run by the previous release, a rewritten agent declares an
integration that release does not ship, and its run is refused.

## Detail — one transcript (script `0074`)

**Run after the release's migrations, before it first serves: the release refuses to boot while a
conversation is left unconverted. Sequence: start the release (it
refuses), run the script, restart.** Staging applies it unattended.

A run and a chat turn now write one store, `transcript_entries` (#2715): the chat no longer reads
`chat_messages`, nor the run page `run_logs`. Without `0074`, a conversation stored before the
release opens empty, its next turn starts with no memory of it, and its read watermarks
(`chat_sessions.last_answer_entry_id` / `last_read_entry_id`, renamed by `0136` but still holding
`chat_messages.seq` values) point at entries they do not name. Runs are not converted.

Each `chat_messages` row, in `seq` order, with the rewrites of `0055`, `0061`, `0067` and `0072`
applied, becomes entries of its conversation:

| stored (AI SDK message part)                                      | entry                                                                                                                                                                |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| user `metadata.appstrate.resume`                                  | user part `integration_resumed`, first (its fields kept when valid)                                                                                                  |
| user `text` (non-empty)                                           | user part `text`                                                                                                                                                     |
| user `file` (`appfile://` or `upload://`)                         | user part `file` (`uri`, `mime_type`, `name`, `size` and `spaceId` from its `providerMetadata.appstrate`)                                                            |
| user `data-agent-prompt`                                          | user part `agent_launch`; `instructions` = its stored launch text, else the message's text                                                                           |
| any other `data-*` part (`data-space-choice`, inert since #2397)  | nothing, as the old replay                                                                                                                                           |
| assistant parts between two `step-start`                          | one assistant entry; `finish_reason` `tool_call` when it calls a tool, else `stop`; the turn's last one `error`, `length` or `content_filter` when the turn ended so |
| assistant `text` / `reasoning` (non-empty)                        | part `text` / `reasoning` without signature (Pi replays no reasoning of an unknown model, as before)                                                                 |
| assistant `tool-<name>` / `dynamic-tool`                          | part `tool_call` (`lookup` from the call's metadata)                                                                                                                 |
| its outcome (`output-available`, `output-error`, `output-denied`) | a `tool` entry `tool_call_response` (`is_error` on the last two; presentation, duration, acted spaces); a call with no outcome has none                              |
| assistant `metadata.appstrate.turn.summary`                       | `compaction` step, its `kept_from_entry_id` the entry its kept history starts at                                                                                     |
| assistant `metadata.appstrate.turn`                               | `turn_end` step, same finish reason and error fields; `tool_step_budget` = the stored one, else the old total cap `maxSteps` minus one                               |
| `run_notice_<run>` message                                        | assistant entry of its own turn `run_notice_<run>`, closed by a `turn_end` step (`finish_reason` `stop`), as the live notice                                         |
| assistant `metadata.appstrate.turn` ending in `deadline`          | a `deadline` step before the `turn_end`, as the live engine writes it; the notice the old chat appended as the message's last text part moves to it                  |

A user message opens a turn (`trn_` + 32 hex, hashed from the conversation and the message id, so
a dry run and the apply mint the same); every assistant message up to the next user message joins
it. A summary the old reader ignored (its anchor not before it, past its message, or on a tool
result) is dropped and counted: the next turn replays the whole history, as it did. A message with
nothing to show is counted and yields nothing. Each entry is validated against the stored schema,
then bounded as the chat bounds it (each part to 64 KiB, the transcript's part limit), then as the
store bounds it (an entry still over 512 KiB, the entry limit, has its parts bounded again at
halving budgets until it fits), so the report counts what the store keeps. Each entry
keeps its message's `created_at`. Each watermark becomes the id of the last entry produced up to
the message its `seq` named (`turn_end` included), `NULL` before any: a read watermark at or past
the answer one stays so.

Losses, counted in the report with the conversations they touch (first 50, by id). Nothing here
keeps the boot refused, so one row cannot hold an instance down:

- a part or message the live chat would not write is **dropped**: an unknown part type (user or
  assistant), a part that is not an object, a malformed agent launch, a message whose role is not
  `user` or `assistant` or whose parts are not a list;
- a part over 64 KiB (a text, a tool's arguments or output) is **bounded to a marker of about 512
  bytes**, as the chat bounds it, and an entry still over 512 KiB (a step of many large tool calls)
  has its parts **bounded again** until it fits, as the store bounds it, counted apart ("bounded to
  fit an entry"). This is permanent once `chat_messages` is dropped: the dry run tells you which
  conversations are concerned, restore the dump to recover them;
- a conversation whose messages hold no part **converts to nothing**: its read watermarks are
  cleared and its `chat_messages` rows, which hold nothing, are deleted so the guard stops counting
  it. One that yields no entry from the parts it holds (dropped, inert `data-*`, a lone
  `step-start`, empty texts) is unconvertible instead (below): deleting its rows would lose them.

Unconvertible, the remaining refusal: a conversation with an entry that is not a stored entry
once converted (a file part without an attachment URI or media type, a tool part without call id or
name, a malformed field the schema checks), or that yields no entry while a message of it holds a
part, has no faithful conversion. It is listed by session and
`seq`, with the reason and never the content, and nothing of it is written. It keeps the boot
refused: fix the row (or delete the conversation) by hand, then re-run.

A conversation whose id is not `chs_` followed by 32 lowercase hex digits (one an API client chose
itself; the dashboard always minted that shape) is converted and stays readable, but the chat API
accepts no new message in it. Ids are not rewritten, other tables reference them: the report counts
and lists them (`conversations whose id the chat refuses`), and they neither fail the run nor keep
the boot refused.

Each batch is one transaction (`lock_timeout` 5s, `statement_timeout` 300s), each conversation in
it converted whole, entries and watermarks: one holding an entry is done, and the next run skips
it. A failure inside a batch rolls the whole batch back, and the next run converts it again.
`chat_messages` and `run_logs` are kept untouched for this release (the rows of a conversation whose
messages hold no part aside); the next one drops them, with this script, its guard entry, the scripts
it imports (`0055`, `0061`, `0067`, `0072`) and their tests.

`set -a && . ./.env && set +a && bun scripts/migration/0074-unified-transcript.ts [--apply]
[--batch-size <n>]`; under PGlite, the database named and the app
stopped (`lib/database-target.ts`). Each batch is bounded (`--batch-size` conversations, inserts of
at most 500 rows); rehearse the run on a restored production dump before the release, and record
its counts in the Log.

Rollback: restore the `pg_dump`. Entries written by this release are not read by the previous one.

## Detail — Run proxy selection retired (script `0075`)

The release removes the proxy a run chose (#2666). Every run now leaves through the one route of the
instance: `PROXY_URL` (`http://` only), or none. Gone with it: an organization's custom proxies
(`org_proxies`), its default (`organizations.default_proxy_id`), a package's choice at the
organization level (`org_package_settings.proxy_id`) and in a space (`space_packages.proxy_id`), a
schedule's override (`package_schedules.proxy_id_override`), the `SYSTEM_PROXIES` catalog and the
`proxies:read|write|delete` permissions. The release reads none of those rows and drops nothing:
no drizzle migration comes with it, and the table and columns stay for this script only. The
follow-up release drops them (below).

**Run after the release's migrations, before it serves: the release refuses to boot while any of it
is stored (the `0075` entry of `PENDING_DATA_SCRIPTS`), so no stored choice is dropped silently.
Sequence: migrate, boot refused by the guard, run the script, restart.** `SYSTEM_PROXIES` is not
stored, so the guard does not see it: an instance whose runs left through its default entry boots,
and its runs then leave through `PROXY_URL`, or directly. Only the dry run of step 1 names that
key, which makes step 1 required on an instance that sets it. `--apply` also removes the
permission strings, which the release drops when it reads one but which are noise in every scope
list, and the `url` a `proxy.created` or `proxy.updated` event recorded in its `after`, which may
carry the proxy's credentials in clear.

Where each command runs: "Where each command runs" at the top of this file. The script reads
`SYSTEM_PROXIES` and `PROXY_URL` from its environment, so run it with the platform's
(`set -a && . ./.env && set +a`, or the Coolify application container's `--env-file`). The shipped
compose does not forward `SYSTEM_PROXIES` to the release's container: pass it,
`docker compose run --rm --no-deps -e SYSTEM_PROXIES appstrate bun scripts/migration/0075-retire-run-proxy-selection.ts`,
or the dry run reports it unset. That command runs the image the directory's `docker-compose.yml`
and `APPSTRATE_VERSION` name: before the deploy, put the release's file and version in place first
(`--no-deps` leaves the running stack as it is), since the previous image does not carry the script.

1. `bun scripts/migration/0075-retire-run-proxy-selection.ts` is the dry run, one READ ONLY
   transaction. Run it with the release's image before the deploy, against the LIVE previous
   release (no stop needed; on an embedded database, stop the app first: PGlite opens in one
   process), to choose the route. It lists the instance's `PROXY_URL` (unset, empty, an `http://`
   URL with or without credentials, or unusable and why) and the `SYSTEM_PROXIES` entries (id,
   label, default, enabled). Then, per organization: its custom proxies, its default, each
   package's choice at the organization level and in each space, and each schedule override. Each
   choice is `custom`, `system`, `none` or a stale reference, and an ENABLED schedule is flagged:
   it may depend on a fixed IP. It also lists the API keys and space roles holding a `proxies:*`
   permission, and counts the other permission-bearing columns holding one and the proxy audit
   events recording a `url`. It prints no proxy URL, host or credential. It exits 1 while anything
   `--apply` would change is left or `SYSTEM_PROXIES` is set (an empty list `[]` included: the
   release warns on the key); 2 on a usage error or with neither `DATABASE_URL` nor
   `PGLITE_DATA_DIR` set. An unusable `PROXY_URL` fails it, dry run or `--apply`, with exit 1: the
   instance section names the reason, then the database client, which validates the platform's
   environment, refuses it, as the release's boot does.
2. Choose the instance's route: set `PROXY_URL` to an `http://` URL, or unset it for none. Remove
   `SYSTEM_PROXIES`: the release ignores it. A site-specific need (a geolocation, a fixed IP for a
   schedule) moves to the service that visits the page, such as Firecrawl's own proxy or location
   setting or a remote browser's. A tenant's proxy becomes the instance's route only if you set it
   as `PROXY_URL` yourself. It then carries every organization's runs, and the script never does it.
3. Stop the app and `pg_dump` the database: `--apply` keeps no copy of what it clears. No schedule
   fires while it is stopped. A run still in flight when the app stops ends like any run
   interrupted by a stop (the orphan pass at the next boot).
4. Deploy the release. Its migrations apply nothing of this change, and its boot refuses, naming
   this script, while anything of it is stored.
5. `--apply`, with the release's image, one transaction: deletes every `org_proxies` row, sets the
   four selection columns NULL, removes the three permissions from `api_keys.scopes`,
   `oauth_clients.scopes`, `oauth_clients.client_credentials_scopes`, `oauth_consents.scopes`,
   `oauth_refresh_tokens.scopes`, `oauth_access_tokens.scopes`, `space_roles.permissions` and
   `cli_refresh_tokens.scope` (script `0054`'s columns plus `client_credentials_scopes`, less
   `device_codes.scope`: `/device/code` stores the scope an anonymous caller posts, so a guard
   counting it could be made to refuse a boot by one request, and the token exchange narrows it to
   the client's scopes), and removes the `url` key from the `after` of every `proxy.created` /
   `proxy.updated` audit event, the rest of the event kept. That removal is the one exception to
   "an audit event's `after` is never rewritten" (drizzle `0046`): the key held the proxy's URL as
   typed, credentials included, in clear, and a URL cannot be split from them in SQL without
   parsing it, so the whole key goes and the event keeps its other keys (the label, the enabled flag). It prints a count per
   column. It exits 0 once nothing of that is left in the database, whatever is left in the
   environment, and a second `--apply` writes nothing. Other package settings (model, generation,
   run size, inputs, connections), schedules (cron, timezone, enabled, inputs), the other audit
   events and the runs, `runs.proxy_label` included, are untouched.
6. Start the release. Its first schedule fire takes the instance's route.

A `deploy/` stack with `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data` (disposable data only; the
self-hosting compose files have no such service) skips steps 3 to 6: its `appstrate-data-scripts`
service runs `0075 --apply` after the migrations, before the platform starts. Choosing the route
(steps 1 and 2) stays the operator's: the script writes nothing to the environment.

`set -a && . ./.env && set +a && bun scripts/migration/0075-retire-run-proxy-selection.ts [--apply]`.
Rows: UNMEASURED; record the counts of the release rehearsal on a production replica in the Log
below (rule 4).

Rollback: this change drops nothing, but the release it ships in is one-way at boot (drizzle
`0135`, above: the beta.76 image reads a column it drops), so going back to beta.76 means restoring
the `pg_dump`. That dump is also the only copy of every value `--apply` cleared (the custom proxies
with their encrypted URLs, the defaults, the choices, the overrides, the grants and the audit urls).

### The follow-up release: the drop migration

The release after the one that ships `0075` deletes the `0075` entry of `PENDING_DATA_SCRIPTS` with
`RETIRED_RUN_PROXY_SELECTION`, `retiredProxyWhere`, `RETIRED_PROXY_PERMISSIONS` and their test,
deletes script `0075` and its test (it imports them), removes the RETIRED declarations of the TS
schema (`orgProxies`, `organizations.defaultProxyId`, the `proxyId` of `packageSettingsColumns`,
`runs.proxyLabel`, `schedules.proxyIdOverride`) and the `org_proxies` entry of `ENCRYPTED_COLUMNS`,
and adds this drizzle migration, with its snapshot (proved by `drizzle-kit generate`: "No schema
changes") and the regenerated `packages/db/schema-catalog.txt`:

```sql
-- Drops the run proxy selection (#2666): the table `org_proxies` (its two foreign keys, two indexes
-- and `org_proxies_source_valid` go with it), `organizations.default_proxy_id`,
-- `org_package_settings.proxy_id`, `space_packages.proxy_id`, `package_schedules.proxy_id_override`
-- and `runs.proxy_label`.
--
-- No application code reads them. The release before this one refused to boot until script `0075`
-- had cleared them. The first statements lock the five sources against writes, then refuse to
-- apply, applying nothing, while a proxy or a selection is left: run
-- 0075-retire-run-proxy-selection.ts --apply from the tag of the release that shipped it
-- (scripts/migration/README.md, "0075"), then migrate again.
--
-- DATA LOSS. `runs.proxy_label` is dropped with its values: the run history keeps everything else,
-- not the label of the proxy a past run left through. A `pg_dump` is its only copy.
--
-- LOCK AND COST. One transaction. `LOCK TABLE … IN SHARE MODE` lets the reads through and holds
-- every write to the five sources until commit, so no row lands between the check and the drops.
-- Each refusal condition scans its table up to the first matching row (the whole table when none
-- matches: no index covers these columns); a table holding one is scanned again to count it for
-- the message. `DROP TABLE` takes ACCESS EXCLUSIVE on `org_proxies` and drops its foreign keys to
-- `organizations` and `user` under a lock on those tables held until commit. Each `DROP COLUMN` is
-- a catalog-only change: no table rewrite, ACCESS EXCLUSIVE on `organizations`,
-- `org_package_settings`, `space_packages`, `package_schedules` and `runs` held from its statement
-- until commit.
LOCK TABLE "org_proxies", "organizations", "org_package_settings", "space_packages", "package_schedules" IN SHARE MODE;--> statement-breakpoint
DO $$
DECLARE
  left_over text := concat_ws(', ',
    CASE WHEN EXISTS (SELECT 1 FROM org_proxies)
      THEN 'org_proxies: ' || (SELECT count(*) FROM org_proxies) END,
    CASE WHEN EXISTS (SELECT 1 FROM organizations WHERE default_proxy_id IS NOT NULL)
      THEN 'organizations.default_proxy_id: ' || (SELECT count(*) FROM organizations WHERE default_proxy_id IS NOT NULL) END,
    CASE WHEN EXISTS (SELECT 1 FROM org_package_settings WHERE proxy_id IS NOT NULL)
      THEN 'org_package_settings.proxy_id: ' || (SELECT count(*) FROM org_package_settings WHERE proxy_id IS NOT NULL) END,
    CASE WHEN EXISTS (SELECT 1 FROM space_packages WHERE proxy_id IS NOT NULL)
      THEN 'space_packages.proxy_id: ' || (SELECT count(*) FROM space_packages WHERE proxy_id IS NOT NULL) END,
    CASE WHEN EXISTS (SELECT 1 FROM package_schedules WHERE proxy_id_override IS NOT NULL)
      THEN 'package_schedules.proxy_id_override: ' || (SELECT count(*) FROM package_schedules WHERE proxy_id_override IS NOT NULL) END
  );
BEGIN
  IF left_over <> '' THEN
    RAISE EXCEPTION 'the run proxy selection is still stored (%): run scripts/migration/0075-retire-run-proxy-selection.ts --apply from the tag of the release that shipped it (app stopped, pg_dump taken), then migrate again',
      left_over;
  END IF;
END $$;--> statement-breakpoint
DROP TABLE "org_proxies";--> statement-breakpoint
ALTER TABLE "organizations" DROP COLUMN "default_proxy_id";--> statement-breakpoint
ALTER TABLE "org_package_settings" DROP COLUMN "proxy_id";--> statement-breakpoint
ALTER TABLE "space_packages" DROP COLUMN "proxy_id";--> statement-breakpoint
ALTER TABLE "package_schedules" DROP COLUMN "proxy_id_override";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "proxy_label";
```

Its test drives the boot migrators (`applyCorePGliteMigrations`, `applyCoreMigrations`): from a
database at the release that shipped `0075` holding a proxy or a selection, the migrate refuses with
that message and applies nothing; once `0075 --apply` has run, it drops the table and the columns
and keeps every other setting and the run history but `proxy_label`. A database where `0075` has
run passes it; the permission strings and audit urls do not gate it, the boot guard already
required them gone.

## Detail — `run_and_wait` calls renamed `start_run` (script `0076`)

**Display only; not a boot guard.** The MCP tool `run_and_wait` is now `start_run` (#2742), with no
alias, and every reader keys on the new name: the run card of a call (`isRunLaunchCall`,
`@appstrate/ui/transcript/run-call`), its presentation, its connect-offer breakout and the redaction
of its connect offers when the conversation is replayed to the model (`OFFER_SOURCES`,
`packages/module-chat/src/connect-offer.ts`). Without `0076`, a call stored before the release
shows as an unknown tool, its run card and connect offers gone, and is replayed to the model under a
name it no longer offers. Nothing is refused, nothing is lost; the app may keep running.

The one stored field naming the tool is `name` of an assistant entry's `tool_call` part in
`transcript_entries`, whatever its owner, a conversation or a run (`@appstrate/core/transcript`).
The `tool_call_response` part names no tool, only the call's `id`, and the `run_launched` step only
the call id. No other store records it: the MCP audit trail records `invoke_operation` alone, the
runs record the launching call by id (`runs.origin_tool_call_id`), the chat rebuilds its Pi session
from the transcript every turn and a run keeps its own in memory, neither writing a session file, and its cache of the server's tool list
is in memory, for 5 minutes. `chat_messages` is read by `0074` alone, which converts a stored
`tool-run_and_wait` part to a `run_and_wait` call: run `0076` once `0074` has run (the boot guard of
the release that shipped `0074` refuses to serve before).

`0076` renames a call named exactly `run_and_wait`. It leaves as is the text that mentions the name
(a message, a reasoning, a tool's response: the old resume instruction among them) and an
integration's namespaced `<ns>__run_and_wait`: a remote server's tool, the platform's own MCP server
reached through an integration included, whose name is the one that server listed. The report counts
those entries. An integration that targets this platform's MCP server names `run_and_wait` in its own
manifest (`tools_policy`, `default_tools`, an agent's selected tools) and in its tool snapshot,
approvals and blocks: that is the author's to update, and its next listing shows `start_run` as a
tool the organization has not decided on (its `tool_admission` applies).

Dry run by default: it prints the database, `before` (entries and calls it would rename) and the
entries `left as is`, and writes nothing. `--apply` commits per page of 100 entries (each page
selected `FOR UPDATE`, rewritten and committed in its own transaction, `lock_timeout` 5s), so the
app can keep serving and an interrupted run is re-run to resume, then prints `renamed` and `after`
and exits 1 unless `after` is 0. The store only appends otherwise, and its NOTIFY trigger fires on
`INSERT`: the rewrite sends nothing to a live reader, which sees the new name on its next load.
Idempotent: a second run finds nothing.

`set -a && . ./.env && set +a && bun scripts/migration/0076-start-run-tool-calls.ts [--apply]`; under
PGlite, the database named and the app stopped (`lib/database-target.ts`). It has no entry in
`PENDING_DATA_SCRIPTS`, so `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data` does not apply it: run it
by hand on staging too. Rows: UNMEASURED; rehearse on a restored dump and record the counts in the
Log.

Verification, read-only (`after` of the script is the same count):

```sql
SELECT count(*) FROM transcript_entries
WHERE kind = 'message'
  AND entry @> '{"role":"assistant","parts":[{"type":"tool_call","name":"run_and_wait"}]}'::jsonb;
```

Rollback: restore the `pg_dump`; the previous release reads only `run_and_wait`.
