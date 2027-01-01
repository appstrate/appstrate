# `scripts/migration/` — one-off data tasks

Operational scripts that rewrite row **contents** once, against the deployments that need it, and are
then finished. They are **not** replayed, **not** part of boot, and **never** live in
`packages/db/drizzle/`. [The migration policy](../../docs/NO_TRANSITIONAL_CODE.md) draws the line
between schema changes and operator-run data changes.

An operator runs them, with one exception. A deployment whose data is disposable (staging) has the
compose `appstrate-data-scripts` service apply the pending ones before the platform starts
(`MIGRATIONS_DATA_SCRIPTS=apply-disposable-data`, `docs/NO_TRANSITIONAL_CODE.md` §2).

## Scripts in this directory

**Boot guard** means the release refuses to serve until the script has run, and names it.

| Script                                                               | What it does                                 | When                                      | Boot guard        |
| -------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------- | ----------------- |
| [`0004`](#0004-oauth-resources-columns-on-a-drifted-database)        | Restores OAuth columns on a drifted database | Only when boot names it                   | Yes               |
| [`0055`](#0055-chat-file-reads-brought-to-receipts)                  | Chat file reads to receipts                  | Superseded by `0074`                      | No                |
| [`0061`](#0061-stored-chat-tool-parts-brought-to-the-current-stamps) | Chat tool parts to the current stamps        | Superseded by `0074`                      | No                |
| [`0067`](#0067-chat-resume-turns-brought-to-the-typed-resume)        | Chat resume turns to the typed resume        | Superseded by `0074`                      | No                |
| [`0071`](#0071-declare-the-sandbox-on-every-stored-agent)            | Every stored agent declares the sandbox      | `beta.77`, after migrations               | Yes               |
| [`0072`](#0072-chat-run-notice-links-moved-to-the-work-frame)        | Run notice links                             | Superseded by `0074`                      | No                |
| [`0073`](#0073-tool-approvals-at-the-organization-alone)             | Deletes space tool approvals                 | `beta.77`, before migrations              | Migration refuses |
| [`0074`](#0074-one-transcript)                                       | Conversations to the transcript              | `beta.77`, after migrations               | Yes               |
| [`0075`](#0075-run-proxy-selection-retired)                          | Clears the run proxy selection               | `beta.77`, after migrations               | Yes               |
| [`0076`](#0076-a-personal-space-for-every-member)                    | A personal space for every member            | Release after `beta.77`, after migrations | Yes               |
| [`0077`](#0077-run_and_wait-calls-renamed-start_run)                 | `run_and_wait` calls renamed `start_run`     | Release after `beta.77`, app serving      | No                |
| [`0078`](#0078-chat-messages-as-runs)                                | Every chat message becomes a run             | Release after `beta.77`, after `0076`     | Yes               |
| [`0079`](#0079-the-direct-call-out-of-agent-drafts)                  | Drafts lose `call_integration_tool`          | Release after `beta.77`, after `0078`     | Yes               |
| [`0080`](#0080-the-retired-api-integrations)                         | Retired integrations to their organizations  | Release after `beta.77`, after `0079`     | Yes               |
| [`0081`](#0081-the-message-of-an-assistant)                          | An assistant's text becomes its message      | Release after `beta.77`, after `0080`     | Yes               |

## The upgrade floor

The upgrade floor is `v1.0.0-beta.75` with its data scripts run. A deployment below it upgrades to
`v1.0.0-beta.74`, then to `v1.0.0-beta.75`, running at each stop the scripts of the releases it
crossed with that stop's image, before it upgrades further.

This directory holds the scripts above the floor. Every script below it is deleted with its test
and its section here (`docs/NO_TRANSITIONAL_CODE.md`, "How to retire", step 4): the code and the
section are at tag `v1.0.0-beta.75`, those of `0041`, `0043`, `0044`, `0045`, `0051`, `0059` and
`0065` at tag `v1.0.0-beta.74`. Their Log rows stay. Kept from below the floor:

- `0004`: its boot probe (`apps/api/src/lib/boot-guards/schema-invariants.ts`) names it, for a
  state a database of any release can be in;
- `0055`, `0061`, `0067`: `0074` imports them, and they go with it.

Four drizzle migrations refuse to apply on a database below the floor: `0128` while `0043`, `0065`
or `0069` has work left, `0130` while `0044` has, `0134` while `0070` has, `0140` while `0048` or
`0062` has. Run the script each one
names from its tag above; `0128` names `0069` "with this release", which is `v1.0.0-beta.75`.

Nothing refuses a database the other scripts below the floor have not run on: run them at their stop.

## Upgrading to `v1.0.0-beta.77`

A deployment upgrading to `v1.0.0-beta.77` from `v1.0.0-beta.75` or `v1.0.0-beta.76` follows this
order once. Each step's detail, counts and rollback are in its script's section below and in the root
`CHANGELOG.md` (Operators). See [Where each command runs](#where-each-command-runs); the `deploy/`
form this release needs is at the end of this section.

**Before the deploy, on the running release:**

1. Under `SANDBOX_ADAPTER=docker`, check the host's Docker Engine: 29.7.1 or newer
   (`docker version`). Under `firecracker`, the `appstrate-runner` daemon is upgraded in the same
   window as the platform.
2. `0075` dry run with the release's image, read-only: the instance's `PROXY_URL` and
   `SYSTEM_PROXIES`, and every stored proxy, choice and grant `--apply` will clear
   ([`0075`](#0075-run-proxy-selection-retired), step 1).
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
3. Run the migrations alone: drizzle `0135` to `0138` (from beta.75, `0132` to `0138`).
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

## Upgrading from `v1.0.0-beta.77`

For the release after `v1.0.0-beta.77`, in order. The root `CHANGELOG.md` (Operators) holds the rest
of what the upgrade asks. From `v1.0.0-beta.75` or `v1.0.0-beta.76` directly, the scripts of
[the section above](#upgrading-to-v100-beta77) run in the same window: `0073` before step 2, then
`0071`, `0074` and `0075` before `0076`.

1. While the app still serves, list
   [what a required file will refuse](#before-the-upgrade-what-a-required-file-will-refuse). Then stop
   the app and `pg_dump` the database: drizzle `0140` is one-way.
2. Migrate. `0140` refuses, changing nothing and saying what to do, while the database holds a
   `package_shares` row (script `0048`, at tag `v1.0.0-beta.75`), a model connection or organization
   model without `config_id` (script `0062`, same tag), a yanked package version, or a webhook delivery
   stored as `pending`.
3. With the app still stopped, run [`0076`](#0076-a-personal-space-for-every-member), then
   [`0078`](#0078-chat-messages-as-runs), each dry run then `--apply`. The release refuses to boot,
   naming the script, while either has work left. An instance that ran a build of `main` since
   `v1.0.0-beta.77` runs [`0079`](#0079-the-direct-call-out-of-agent-drafts) next; elsewhere it has
   nothing to do. Then [`0080`](#0080-the-retired-api-integrations), on every instance. Last,
   [`0081`](#0081-the-message-of-an-assistant), on an instance that ran a build of `main` as well;
   elsewhere it has nothing to do.
4. Start the release. From here on, going back to `v1.0.0-beta.77` means restoring the dump of step 1:
   no older release reads a conversation `0078` converted, or that a new message was added to.
5. With the app serving, run [`0077`](#0077-run_and_wait-calls-renamed-start_run).

## Where each command runs

A dry run is the command as written in a script's section; append `--apply` to commit.

### `examples/self-hosting/` (Compose)

The release image carries `scripts/migration/`. The migrate service is
`docker compose run --rm migrate`, and a `.ts` script is
`docker compose run --rm --no-deps appstrate bun scripts/migration/<script>.ts`.

### `deploy/` (Coolify)

Never a bare `docker compose` from a checkout of `deploy/`. Its `name: appstrate-prod` is inert under
Coolify, which names the project after the resource UUID. A bare run creates an empty
`appstrate-prod_pgdata`, migrates that, reports success, and the scripts never touch the real database.

Run the release image instead:

- in the network namespace of the resource's own database container (labelled
  `com.docker.compose.project=<resource-uuid>` and
  `com.docker.compose.service=appstrate-postgres`);
- with the stopped application container's environment. A script imports `@appstrate/db/client`,
  which validates the platform's whole environment schema, so `DATABASE_URL` alone fails on the
  missing secrets before connecting. That `DATABASE_URL` must name that postgres.

```sh
docker run --rm --network container:<postgres container> \
  --env-file <(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' <app container>) \
  ghcr.io/appstrate/appstrate:<version> bun scripts/migration/<script>.ts
```

The migrations run the same way, with `bun packages/db/src/migrate.ts`. The release runbook holds the
exact form. Upgrading from beta.76, that environment needs two changes first: see
[Upgrading to `v1.0.0-beta.77`](#upgrading-to-v100-beta77).

### Embedded database (tier 0, no `DATABASE_URL`)

From the platform's directory, with the platform stopped (PGlite opens in one process at a time) and
the database named:

```sh
PGLITE_DATA_DIR=./data/pglite bun scripts/migration/<script>.ts
```

Use the `.env`'s value of `PGLITE_DATA_DIR` if it sets one. With neither variable set, a script exits
2 rather than open the default directory (`lib/database-target.ts`). The platform applies the
migrations itself there: start it once (it stops itself while a data script is pending), run the
scripts that follow the migrations, start it again.

## `0004`: OAuth `resources` columns on a drifted database

Only for a database whose boot refuses and names this file
(`assertOAuthResourceColumnsPresent`, `apps/api/src/lib/boot-guards/schema-invariants.ts`): its
migration journal carries a date in the future, so drizzle reported nothing pending while migration
`0006` was never applied. Token mint then fails on resource and MCP flows. PGlite cannot reach this
state.

The script adds the `resources` column to `oauth_access_tokens`, `oauth_consents` and
`oauth_refresh_tokens`, and restores the default of `oauth_clients.level`, in one transaction. A
second run changes nothing. It restores that one migration only: every other migration the same
drift skipped stays missing. Read the file's header first: it gives the query that shows how far the
drift goes, and the checks before and after.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/migration/0004-oauth-resources-watermark-drift.sql
```

Not rehearsed, counts UNMEASURED.

## `0055`: chat file reads brought to receipts

**Superseded by [`0074`](#0074-one-transcript)**, which applies this rewrite to every row it
converts: an install that runs `0074` need not run it.

A `read_file` / `read_resource` call on an `appfile://` file used to store what the model read, the
text verbatim or the bytes in base64. The script replaces that content with the receipt the chat now
stores (`uri`, `mimeType`, `size`, `note`), in `chat_messages.content`. Receipts, file metadata and
`skill://` reads stay as they are.

Run it in the release window, app stopped. The dry run counts the messages and calls; `--apply`
rewrites them in one transaction and exits 1 unless none is left. A second run finds nothing.

```sh
set -a && . ./.env && set +a && bun scripts/migration/0055-chat-file-read-receipts.ts [--apply]
```

## `0061`: stored chat tool parts brought to the current stamps

**Superseded by [`0074`](#0074-one-transcript)**, which applies this rewrite to every row it
converts: an install that runs `0074` need not run it.

**Display only; not a boot guard.** Two contracts of a stored tool part changed, and the readers keep
no compatibility read:

- the spaces a successful call acted in were stored as `output.actedSpaceIds`; they now live only in
  `resultProviderMetadata.appstrate.actedSpaceIds` (`appstrateToolPartMetadataSchema`);
- the model-facing `[turn budget] …` note, the trailing text block of a tool result, was recognised by
  its text; it is now recognised only by its `_meta` marker (`turnBudgetNoteBlock`).

Without `0061`, an old conversation loses the space badge of its calls and shows the budget note text
in the old results. Nothing is refused, nothing is lost; the app may keep running.

`0061` rewrites `chat_messages.content` only (the table has no `updated_at`):

| Stored                                                                                    | Rewritten as                                                                                                                      |
| ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `output.actedSpaceIds`, a list of strings                                                 | Moved into `resultProviderMetadata.appstrate.actedSpaceIds`, merged with the metadata there; a present value is never overwritten |
| `output.actedSpaceIds`, anything else                                                     | Dropped from the output, stamped nowhere                                                                                          |
| Trailing `[turn budget] ` block without marker, in `output.content` or a bare block array | Replaced by the block `turnBudgetNoteBlock` produces                                                                              |

It is a dry run by default: it prints `messages scanned`, `parts rewritten (actedSpaceIds)`,
`dropped (malformed actedSpaceIds)`, `blocks marked (turn budget)` and `rows changed`, and writes
nothing. `--apply` commits per page of 100 rows (each page selected `FOR UPDATE` in its own short
transaction, `lock_timeout` 5s), so an interrupted run is re-run to resume. It exits 1 unless none is
left. A second run finds nothing.

```sh
set -a && . ./.env && set +a && bun scripts/migration/0061-chat-tool-part-stamps.ts [--apply]
```

Under PGlite, name the database and stop the app (`lib/database-target.ts`). Rows: UNMEASURED;
rehearse on a restored dump and record the counts in the [Log](#log). Rollback: restore the backup;
not needed, the rewritten form is the one every reader understands.

## `0067`: chat resume turns brought to the typed resume

**Superseded by [`0074`](#0074-one-transcript)**, which applies this rewrite to every row it
converts: an install that runs `0074` need not run it.

**Display only; not a boot guard.** A connect card resumed the conversation with a user message whose
text started with a sentinel (`U+2063appstrate:integration-connected…`) followed by JSON. The resume
is now `metadata.appstrate.resume` (`appstrateResumeSchema`, `@appstrate/core/chat-turn-metadata`)
and the text is the instruction alone. The reader keeps no compatibility read: until the script has
run, an old conversation shows the sentinel text instead of its resume notice.

`0067` rewrites `chat_messages.content` only, with the run shape of `0061`: dry run by default, each
page of 100 rows selected `FOR UPDATE` and committed in its own transaction, so an interrupted run is
re-run to resume. An unreadable sentinel yields an empty `resume`, and a `resume` already present is
kept.

```sh
set -a && . ./.env && set +a && bun scripts/migration/0067-chat-resume-metadata.ts [--apply]
```

Rows: UNMEASURED; rehearse on a restored dump. Rollback: restore the `pg_dump`; the previous release
reads only the old shapes.

## `0071`: declare the sandbox on every stored agent

**Run before the platform first serves on this release (after the release's migration `0135`,
which touches no table this script reads): the release refuses to boot while a manifest below is left (the `0071` entry
of `PENDING_DATA_SCRIPTS`, named "on upgrading to this release"). Sequence: start the release (it
refuses), run the script, restart.** Staging applies it unattended.

A run now receives the terminal and file tools (`bash`, `read`, `write`, `edit`, `grep`, `find`,
`ls`) and a workspace only when its agent declares the `@appstrate/sandbox` system integration
(#2646). Every agent written before this release had them without declaring anything, and nothing
in a manifest tells which of them uses them, so each one declares it, required.

In one transaction,
each agent manifest (the package's `type` is `agent`; an inline run's shadow, `ephemeral`, is
none, nor is a personal assistant, which `0078` creates) of `package_versions.manifest` and `packages.draft_manifest` not declaring
`@appstrate/sandbox` with `required: true`:

- gains `dependencies.integrations."@appstrate/sandbox"` = `^1.0.0` (a string range already there
  is kept) and `integrations_configuration."@appstrate/sandbox".required` = `true` (the entry's
  other keys kept, a `required: false` turned to `true`);
- a version also gains its `package_version_dependencies` row; a draft's `lock_version` is
  incremented (an editor tab opened before the window is refused on save instead of writing the
  old manifest back), its `updated_at` left alone.

**The window.** It is read from the database, not given: it is open while
the sandbox system package has no `packages` row, and the release's first serving boot writes that
row (`syncSystemPackagesToDb`, after the guard).

No timestamp marks it: a draft settled against its
latest version (`settleDraftAgainstLatest`) or a version whose content is replaced
(`replaceVersionContent`) keeps an older one. Once the row exists, the guard and the script count
and rewrite nothing, whatever is saved, imported or published afterwards: an agent without the
sandbox is then an author's choice. Each write is one organization's rows (system agents are their
own group), and the script prints per organization and store what it rewrites.

**If that boot's system-package sync fails for the sandbox**, the window stays open. The sync is not
all-or-nothing: each package's upsert catches its own failure (`Failed to sync canonical system
package`, `services/system-packages-sync.ts`), and `bootServing` only logs a failure of the whole pass
(`Could not sync system packages`), so the platform serves with every other system package.

Every agent saved meanwhile without the sandbox then counts as pending, and the next boot refuses. The
operator fixes the sync's cause from that log line, and runs the script again before restarting,
knowing it also declares the sandbox on the agents written meanwhile (their authors can remove it
once the platform has served).

**What the rewrite does not change:**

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

**Malformed:** a manifest that is not an object (JSON `null`, an array) or whose `dependencies`,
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

## `0072`: chat run notice links moved to the Work frame

**Superseded by [`0074`](#0074-one-transcript)**, which applies this rewrite to every row it
converts: an install that runs `0074` need not run it.

**Display only; not a boot guard. Run after the release; the app may keep running.** A run that
finished after the chat turn that launched it posted a notice into the transcript (`chat_messages`,
message id `run_notice_<runId>`, one assistant text part). The notice linked
`/agents/<@scope/name>/runs/<runId>`, optionally followed by `?enterSpace=<spc_…>`.

The dashboard's addresses moved to frames. For one release a former address opens its page in the
reader's LAST organization, which is not the run's when the reader belongs to several. The run's page
is `/o/<orgId>/s/<spaceId>/agents/<@scope/name>/runs/<runId>` (`runPath`,
`@appstrate/core/dashboard-addresses`): a stored link names the organization by id, which a rename of
its slug does not break.

`0072` rewrites that link only:

- the organization is the session's; the space is the link's `enterSpace`, else the run's own
  (`runs.space_id`);
- only the exact opening the retired `runNoticeText` wrote is matched, its run id equal to the
  message id's, so a link a model wrote is never touched;
- a notice whose run no longer exists keeps its link and is counted as left as is.

Each page of 100 rows is selected `FOR UPDATE` and committed in its own transaction, so an
interrupted run is re-run to resume. That departs from rule 2 (« One transaction ») on purpose, as
`0061` and `0067` do: the rows are live transcripts, and one transaction would hold a lock on every
notice for the whole run. Each page is idempotent, so a failure leaves whole pages rewritten and
nothing half-done.

```sh
set -a && . ./.env && set +a && bun scripts/migration/0072-chat-run-notice-links.ts [--apply]
```

Rows: UNMEASURED; rehearse on a restored dump. Rollback: restore the `pg_dump`; the previous release
reads only the former addresses.

## `0073`: tool approvals at the organization alone

**Run before drizzle `0135`, with the app stopped.** The organization alone approves an integration's
tools. Drizzle `0135` drops
`integration_tool_approvals.space_id` and rebuilds the one-unread-notice index of
`integration_tools_review` without the space. It refuses first, applying nothing, while a space
approval (`space_id IS NOT NULL`) remains, or two unread review notices of one recipient for the
same integration.

`0073` deletes both in one transaction: a space approval's tool waits for the
organization's review (fail closed; the organization's own approvals are untouched), and of the
repeated notices the newest is kept. Its dry run prints both counts; a database where both are 0
needs no `--apply`. It goes, with
`apps/api/test/unit/migration-0135-org-tool-governance.test.ts` and this section, once the upgrade
floor reaches `v1.0.0-beta.77`.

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
   - `deploy/` (Coolify) and the embedded database: [Where each command runs](#where-each-command-runs).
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

## `0074`: one transcript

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

**Turns, bounds and watermarks.**

A user message opens a turn (`trn_` + 32 hex, hashed from the conversation and the message id, so
a dry run and the apply mint the same); every assistant message up to the next user message joins
it.

A summary the old reader ignored (its anchor not before it, past its message, or on a tool
result) is dropped and counted: the next turn replays the whole history, as it did. A message with
nothing to show is counted and yields nothing.

Each entry is validated against the stored schema,
then bounded as the chat bounds it (each part to 64 KiB, a person's message text to 256 KiB), then as the
store bounds it (an entry still over 512 KiB, the entry limit, has its parts bounded again at
halving budgets until it fits), so the report counts what the store keeps.

Each entry keeps its message's `created_at`. Each watermark becomes the id of the last entry produced up to
the message its `seq` named (`turn_end` included), `NULL` before any: a read watermark at or past
the answer one stays so.

**Losses**, counted in the report with the conversations they touch (first 50, by id). Nothing here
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

**Unconvertible**, the remaining refusal: a conversation with an entry that is not a stored entry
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
`chat_messages` and `run_logs` are kept untouched (the rows of a conversation whose
messages hold no part aside). Both go once the upgrade floor reaches `v1.0.0-beta.77`, with this
script and the scripts it imports (`0055`, `0061`, `0067`, `0072`): the `removeWhen` of the `0074`
entry of `PENDING_DATA_SCRIPTS` lists everything.

`set -a && . ./.env && set +a && bun scripts/migration/0074-unified-transcript.ts [--apply]
[--batch-size <n>]`; under PGlite, the database named and the app
stopped (`lib/database-target.ts`). Each batch is bounded (`--batch-size` conversations, inserts of
at most 500 rows). Rehearse the run on a restored production dump before the release, and record
its counts in the [Log](#log).

Rollback: restore the `pg_dump`. Entries written by this release are not read by the previous one.

## `0075`: run proxy selection retired

The release removes the proxy a run chose (#2666). Every run now leaves through the one route of the
instance: `PROXY_URL` (`http://` only), or none.

Gone with it: an organization's custom proxies
(`org_proxies`), its default (`organizations.default_proxy_id`), a package's choice at the
organization level (`org_package_settings.proxy_id`) and in a space (`space_packages.proxy_id`), a
schedule's override (`package_schedules.proxy_id_override`), the `SYSTEM_PROXIES` catalog and the
`proxies:read|write|delete` permissions.

The release reads none of those rows and drops nothing:
no drizzle migration comes with it, and the table and columns stay for this script only: a
drizzle migration drops them with it (below).

**Run after the release's migrations, before it serves: the release refuses to boot while any of it
is stored (the `0075` entry of `PENDING_DATA_SCRIPTS`), so no stored choice is dropped silently.
Sequence: migrate, boot refused by the guard, run the script, restart.** `SYSTEM_PROXIES` is not
stored, so the guard does not see it: an instance whose runs left through its default entry boots,
and its runs then leave through `PROXY_URL`, or directly. Only the dry run of step 1 names that
key, which makes step 1 required on an instance that sets it.

`--apply` also removes the
permission strings, which the release drops when it reads one but which are noise in every scope
list, and the `url` a `proxy.created` or `proxy.updated` event recorded in its `after`, which may
carry the proxy's credentials in clear.

See [Where each command runs](#where-each-command-runs). The script reads
`SYSTEM_PROXIES` and `PROXY_URL` from its environment, so run it with the platform's
(`set -a && . ./.env && set +a`, or the Coolify application container's `--env-file`). The shipped
compose does not forward `SYSTEM_PROXIES` to the release's container: pass it,
`docker compose run --rm --no-deps -e SYSTEM_PROXIES appstrate bun scripts/migration/0075-retire-run-proxy-selection.ts`,
or the dry run reports it unset.

That command runs the image the directory's `docker-compose.yml`
and `APPSTRATE_VERSION` name: before the deploy, put the release's file and version in place first
(`--no-deps` leaves the running stack as it is), since the previous image does not carry the script.

1. `bun scripts/migration/0075-retire-run-proxy-selection.ts` is the dry run, one READ ONLY
   transaction. Run it with the release's image before the deploy, against the LIVE previous
   release (no stop needed; on an embedded database, stop the app first: PGlite opens in one
   process), to choose the route.

   It lists the instance's `PROXY_URL` (unset, empty, an `http://`
   URL with or without credentials, or unusable and why) and the `SYSTEM_PROXIES` entries (id,
   label, default, enabled).

   Then, per organization: its custom proxies, its default, each
   package's choice at the organization level and in each space, and each schedule override. Each
   choice is `custom`, `system`, `none` or a stale reference, and an ENABLED schedule is flagged:
   it may depend on a fixed IP. It also lists the API keys and space roles holding a `proxies:*`
   permission, and counts the other permission-bearing columns holding one and the proxy audit
   events recording a `url`. It prints no proxy URL, host or credential.

   It exits 1 while anything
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
5. `--apply`, with the release's image, one transaction:
   - deletes every `org_proxies` row and sets the four selection columns NULL;
   - removes the three permissions from `api_keys.scopes`, `oauth_clients.scopes`,
     `oauth_clients.client_credentials_scopes`, `oauth_consents.scopes`, `oauth_refresh_tokens.scopes`,
     `oauth_access_tokens.scopes`, `space_roles.permissions` and `cli_refresh_tokens.scope`. Not
     `device_codes.scope`: `/device/code` stores the scope an anonymous caller posts, so a guard
     counting it could be made to refuse a boot by one request, and the token exchange narrows it to
     the client's scopes;
   - removes the `url` key from the `after` of every `proxy.created` / `proxy.updated` audit event,
     the rest of the event kept.

   That last removal is the one exception to "an audit event's `after` is never rewritten" (drizzle
   `0046`): the key held the proxy's URL as typed, credentials included, in clear. A URL cannot be
   split from them in SQL without parsing it, so the whole key goes and the event keeps its other keys
   (the label, the enabled flag).

   It prints a count per column and exits 0 once nothing of that is left in the database, whatever is
   left in the environment. A second `--apply` writes nothing. Untouched: other package settings
   (model, generation, run size, inputs, connections), schedules (cron, timezone, enabled, inputs),
   the other audit events and the runs, `runs.proxy_label` included.

6. Start the release. Its first schedule fire takes the instance's route.

A `deploy/` stack with `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data` (disposable data only; the
self-hosting compose files have no such service) skips steps 3 to 6: its `appstrate-data-scripts`
service runs `0075 --apply` after the migrations, before the platform starts. Choosing the route
(steps 1 and 2) stays the operator's: the script writes nothing to the environment.

`set -a && . ./.env && set +a && bun scripts/migration/0075-retire-run-proxy-selection.ts [--apply]`.
Rows: UNMEASURED; record the counts of the release rehearsal on a production replica in the
[Log](#log) (rule 4 of [Writing one](#writing-one)).

Rollback: this change drops nothing, but the release it ships in is one-way at boot (drizzle
`0135`, above: the beta.76 image reads a column it drops), so going back to beta.76 means restoring
the `pg_dump`. That dump is also the only copy of every value `--apply` cleared (the custom proxies
with their encrypted URLs, the defaults, the choices, the overrides, the grants and the audit urls).

### The drop migration

Once the upgrade floor reaches `v1.0.0-beta.77`, one change deletes this script and what the
`removeWhen` of the `0075` entry of `PENDING_DATA_SCRIPTS` lists, and adds this drizzle migration,
with its snapshot (proved by `drizzle-kit generate`: "No schema changes") and the regenerated
`packages/db/schema-catalog.txt`:

```sql
-- Drops the run proxy selection (#2666): the table `org_proxies` (its two foreign keys, two indexes
-- and `org_proxies_source_valid` go with it), `organizations.default_proxy_id`,
-- `org_package_settings.proxy_id`, `space_packages.proxy_id`, `package_schedules.proxy_id_override`
-- and `runs.proxy_label`.
--
-- No application code reads them. `v1.0.0-beta.77` refused to boot until script `0075` had
-- cleared them. The first statements lock the five sources against writes, then refuse to
-- apply, applying nothing, while a proxy or a selection is left: run
-- 0075-retire-run-proxy-selection.ts --apply from the release tag `v1.0.0-beta.77`
-- (its scripts/migration/README.md, "0075"), then migrate again.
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
    RAISE EXCEPTION 'the run proxy selection is still stored (%): run scripts/migration/0075-retire-run-proxy-selection.ts --apply from the release tag v1.0.0-beta.77 (app stopped, pg_dump taken), then migrate again',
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

## `0076`: a personal space for every member

**Ships in the release after `v1.0.0-beta.77`. Run before the platform first serves on it, after its
migrations: the release refuses to
boot while a member has no personal space (the `0076` entry of `PENDING_DATA_SCRIPTS`, named "on
upgrading to this release"). Sequence: start the release (it refuses), run the script, restart.**
Staging applies it unattended.

A personal space comes with the membership: organization creation, first-boot bootstrap, invitation
and SSO sign-up each write both in one transaction (`provisionOrg`, `provisionMember`). A member
older than that feature got theirs from `GET /api/spaces`, which created it on the first listing;
this release's listing only reads. The script provisions, in one transaction, the space of every
`org_members` row with no live one (`MISSING_PERSONAL_SPACE`), through the function the membership
writes use (`ensurePersonalSpace`): a new private space or, for a member whose own space is
orphaned, that space taken back with its content. It touches no other row.

`set -a && . ./.env && set +a && bun scripts/migration/0076-provision-personal-spaces.ts [--apply]`;
under PGlite, the database named and the app stopped (`lib/database-target.ts`). The dry run prints
the spaces per organization; `--apply` exits 1 unless the boot guard's count is then 0, and a second
`--apply` writes nothing. Counts unmeasured: rehearse on a restored production dump and record them
in the Log.

A membership inserted by hand, outside the platform, has no personal space: the next boot refuses
and names this script, which provisions it.

Rollback: none needed. The previous release creates the same row on the member's first listing.

## `0077`: `run_and_wait` calls renamed `start_run`

**Ships in the release after `v1.0.0-beta.77`. Display only; not a boot guard; the app may keep
running.** The MCP tool `run_and_wait` is now `start_run`, with no
alias, and every reader keys on the new name: the run card of a call (`isRunLaunchCall`,
`@appstrate/ui/transcript/run-call`), its presentation, its connect-offer breakout and the redaction
of its connect offers when the conversation is replayed to the model (`OFFER_SOURCES`,
`packages/core/src/connect-offer.ts`). Without `0077`, a call stored before the release
shows as an unknown tool, its run card and connect offers gone, and is replayed to the model under a
name it no longer offers. Nothing is refused, nothing is lost.

The one stored field naming the tool is `name` of an assistant entry's `tool_call` part in
`transcript_entries`, whatever its owner, a conversation or a run (`@appstrate/core/transcript`).
The `tool_call_response` part names no tool, only the call's `id`, and the `run_launched` step only the call id.

No other store records it: the MCP audit trail records `invoke_operation` alone, the
runs record the launching call by id (`runs.origin_tool_call_id`), the chat rebuilds its Pi session
from the transcript every turn and a run keeps its own in memory, neither writing a session file, and its cache of the server's tool list
is in memory, for 5 minutes.

`chat_messages` is read by `0074` alone, which converts a stored
`tool-run_and_wait` part to a `run_and_wait` call: run `0077` once `0074` has run (the boot guard of
the release that shipped `0074` refuses to serve before).

`0077` renames a call named exactly `run_and_wait`. It leaves as is the text that mentions the name
(a message, a reasoning, a tool's response: the old resume instruction among them) and an
integration's namespaced `<ns>__run_and_wait`: a remote server's tool, the platform's own MCP server
reached through an integration included, whose name is the one that server listed. The report counts
those entries.

An integration that targets this platform's MCP server names `run_and_wait` in its own
manifest (`tools_policy`, `default_tools`, an agent's selected tools) and in its tool snapshot,
approvals and blocks: that is the author's to update, and its next listing shows `start_run` as a
tool the organization has not decided on (its `tool_admission` applies).

Dry run by default: it prints the database, `before` (entries and calls it would rename) and the
entries `left as is`, and writes nothing. `--apply` commits per page of 100 entries (each page
selected `FOR UPDATE`, rewritten and committed in its own transaction, `lock_timeout` 5s), so the
app can keep serving and an interrupted run is re-run to resume, then prints `renamed` and `after`
and exits 1 unless `after` is 0.

The store only appends otherwise, and its NOTIFY trigger fires on
`INSERT`: the rewrite sends nothing to a live reader, which sees the new name on its next load.
Idempotent: a second run finds nothing.

`set -a && . ./.env && set +a && bun scripts/migration/0077-start-run-tool-calls.ts [--apply]`; under
PGlite, the database named and the app stopped (`lib/database-target.ts`). It has no entry in
`PENDING_DATA_SCRIPTS`, so `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data` does not apply it: run it
by hand on staging too. Rows: UNMEASURED; rehearse on a restored dump and record the counts in the
Log.

Verification, read-only (`after` of the script is the same count):

```sql
SELECT count(*) FROM transcript_entries
WHERE kind = 'message'
  AND entry::jsonb @> '{"role":"assistant","parts":[{"type":"tool_call","name":"run_and_wait"}]}';
```

Rollback: restore the `pg_dump`; the previous release reads only `run_and_wait`.

## `0078`: chat messages as runs

**Ships in the release after `v1.0.0-beta.77`. Run with the app STOPPED, after its migrations (drizzle
`0156`) and after `0076`: the release refuses to boot while a conversation is left to convert (the
`0078` entry of `PENDING_DATA_SCRIPTS`). An instance with no conversation boots without it.** Staging
applies it unattended.

A message of the chat is a run of its author's personal assistant (`docs/architecture/ASSISTANT.md`).
Each turn stored by `v1.0.0-beta.77` or a build since becomes one finished run in its author's
personal space, linked to the one before it; the assistant is created for a member who has none. An
entry gains its run (`run_id`, and `turn_id` that names it) and keeps its position, date and bytes.

- **Status.** What the turn recorded: answered, stopped by its author, failed. A turn the platform cut,
  or that was in flight when it stopped, is `failed`.
- **Cost.** The ledger (`llm_usage`) is not written. The spend stays the conversation's, with the same
  totals per conversation and per organization, and a converted message shows none of its own.
- **Choices.** The conversation keeps the model it last ran on, and its last message the language, the
  role preview, the model of the one-off runs, the context of every space and what became of each pinned
  skill, which the next message goes on with.
- **Launched runs** name the message that launched them (`runs.origin_run_id`). One whose call is in no
  message is listed and stays the conversation's: every run launched before `v1.0.0-beta.77` is, no
  release before it recorded the call. An end still owed to the conversation stays owed.
- **Left alone:** a run's notice (an entry of the conversation alone, no message), and the
  conversations of authors gone.

`set -a && . ./.env && set +a && bun scripts/migration/0078-chat-conversations-to-runs.ts [--apply] [--delete-departed]`;
under PGlite, the database named and the app stopped (`lib/database-target.ts`).

**Dry run** (default): reads, writes nothing, takes no lock. It prints how many conversations, messages
and entries it would convert, then each kind of anomaly with its count and the first 50 ids: messages
the platform cut or that lasted more than 24.8 days (the longest duration a run can tell, which they
get), answers with no message before them, launched runs tied to no message, conversations of authors who
left. None of these stops `--apply`. A `WARNING` says that a run gave a sign of life less than a minute
ago: stop the platform. It needs the release's schema: to see the report before
the window, run it on a restored dump that the release has migrated.

**It refuses to start**, dry run included, exit 1 and nothing written, while `0074` or `0076` has work
left, and on a turn no release wrote (`not known, nothing can be converted`, with the ids). Do not edit
such rows: report them.

**`--apply`** converts each conversation in a transaction of its own and prints a line per 1,000. At the
end it compares every entry and every ledger row of the conversations with what they were, then reads
each conversation with the function its next message reads its history with, which has to give every
entry back, and prints `0078: APPLIED — committed.` Any other
last line is `0078: FAILED`, exit 1, and says which of these it is:

| What it says                               | State                                                       | What to do                                                             |
| ------------------------------------------ | ----------------------------------------------------------- | ---------------------------------------------------------------------- |
| `conversation <id> could not be converted` | Those before it are whole, it is as it was                  | Fix the cause it names, run the script again: it goes on with the rest |
| `got a message while the script ran`       | The platform was serving                                    | Stop the platform, run the script again                                |
| `is not what it was`                       | A stored entry or a ledger row changed                      | Do not start the platform: restore the dump                            |
| `not start from their whole history`       | All converted; the model would read less of the listed ones | Do not start the platform: restore the dump                            |

Cut from outside (a lost connection, a killed process), it leaves no conversation half converted: run it
again. Once done, another run finds nothing and only reads the conversations again.

**Authors gone.** The conversations of someone who left the organization less than 30 days ago are
converted: their space waits for them, and is erased with them. Those of an author with no personal space
left cannot be runs of anyone: they are listed, kept, and read by no one. `--delete-departed` deletes
them with their files (their spend stays); without it, a later run may still convert them if their author
is back: no boot waits for that, and the dry run lists them apart. The next release's migrations delete
those whose author is still gone.

**Duration.** 20,000 conversations of 10 messages (1,000,000 entries, 853 MB) beside 100,000 other runs
took 7 s for the dry run and 143 s for `--apply` (112 s to convert, 24 s to read each conversation back),
on PostgreSQL 17 on a laptop, under 270 MB of memory. A conversation of 100,000 entries and 1.6 GB took
10 s to convert, 12 s to read back and 390 MB. Plan free disk for a second copy of `transcript_entries`
(853 MB became 1.3 GB): each entry is rewritten, and its former place is reused later, not given back.

**Rollback: none by code.** `v1.0.0-beta.77` and earlier builds do not read a converted conversation: they
would answer with no memory of it. Restore the dump taken before the migrations, which loses what was
written since.

## `0079`: the direct call out of agent drafts

**Ships in the release after `v1.0.0-beta.77`. Run with the app STOPPED, after `0078`: the release
refuses to boot while a draft names the tool (the `0079` entry of `PENDING_DATA_SCRIPTS`). An instance
that goes from one release to the next has nothing pending: no release offered an agent that tool.**
Staging applies it unattended.

An agent uses an integration through its own list, so `@appstrate/platform` offers it no
`call_integration_tool`. The script takes that name out of every agent draft that selects it, a
personal assistant's included. A draft that selected nothing else of `@appstrate/platform` no longer
declares it. Published versions keep the name, and their runs go without the tool.

`set -a && . ./.env && set +a && bun scripts/migration/0079-direct-call-out-of-drafts.ts [--apply]`;
under PGlite, the database named (`lib/database-target.ts`). The dry run lists the drafts, each with
its organization. `--apply` runs in one transaction, prints `0079: APPLIED — committed.` and exits 1
while a draft is left; run again, it writes nothing.

Rollback: select the tool again in the agent's editor, on a build that offers it.

## `0080`: the retired API integrations

**Ships in the release after `v1.0.0-beta.77`. Run on every instance with the app STOPPED, after `0079`:
the release refuses to boot while one of the fourteen packages is left (the `0080` entry of
`PENDING_DATA_SCRIPTS`).** Staging applies it unattended.

The release no longer ships `@appstrate/airtable`, `@appstrate/calendly`, `@appstrate/canva`,
`@appstrate/dropbox`, `@appstrate/fathom`, `@appstrate/firecrawl`, `@appstrate/github`,
`@appstrate/google-calendar`, `@appstrate/google-sheets`, `@appstrate/intercom`, `@appstrate/jira`,
`@appstrate/mailchimp`, `@appstrate/notion` and `@appstrate/stripe`: the package of the same name
followed by `-mcp` replaces each. Removing an archive leaves its row, which every organization would
keep seeing, so the script deletes the fourteen. An organization that uses one first gets it as a
package of its own. An instance that ran a build of `main` whose `0080` retired fewer runs it again:
it hands over what is left.

`set -a && . ./.env && set +a && bun scripts/migration/0080-retire-api-integrations.ts [--apply]`;
under PGlite, the database named (`lib/database-target.ts`). It copies archives, so it needs the
platform's file storage as well as its database: the `S3_*` and `AWS_*` variables of the platform's
container and a reachable bucket, or its `FS_STORAGE_PATH`. It stops, the dry run included, when the
archive to copy is not there.

**Who gets a copy.** An organization that has it switched on in a space, holds a connection, an OAuth
client, a pin, a default or an offer of it, or has a package (draft or published version) that names
it. The others no longer see it.

**The copy.** The version shipped last, named `@<organization slug>/<name>`, or `<name>-api` when that
id is taken. It works as before and gets no update from Appstrate: the organization edits it from
then on. Its home is a team space where it was on, the default one first, else the default space,
where it stays off. Whoever may configure integrations in that space (its builders and
administrators) can now edit the copy, the addresses its credentials may be sent to included, and
manage its OAuth clients, which only the organization's administrators could. Every OAuth client of
it serves that space too; a space keeps the default client it had. Move the home if that space is
the wrong one.

**What follows it.** Connections, with their credentials, OAuth clients, pins, defaults, offers, tool
approvals, schedules, runs that wait for an answer, call history, webhooks filtered on it, and every
draft and published version that names it. It stays on where it was on and off where it was off,
personal spaces included, where no access screen lists it. A space that never switched it on no
longer finds it in its catalogue, until it is shared from its home. The archives of the published
versions keep the former id, and a run reads the database's manifest, as with `0071`. A webhook
filtered on it is switched off in an organization that gets no copy.

**Version ranges.** The platform ran the shipped version whatever an agent, a schedule or a run asked
for. A copy's range is obeyed, so one the copied version does not satisfy, `draft` included, becomes
`^<version>`; the report counts them.

**To do by hand.** The names of its tools change: they start with the copy's id, cut at 20
characters, which the report gives (`appstrate_firecrawl__` becomes `acme_firecrawl__` for `acme`,
`acme_company_firecra__` for `acme-company`). Two integrations of a run cut to the same prefix are
told apart by a number, `_2` for the second. The report lists the packages whose draft text
names the former id or its tools: the script corrects none. Correct them, then publish, since an
agent runs its latest published version.

**It refuses, changing nothing,** while an organization uses the platform's OAuth client
(`SYSTEM_INTEGRATIONS`) of one of the fourteen, and names it: that client serves the id it is declared
for, so the connections would no longer renew. On the release that runs, that organization registers
an OAuth client of its own, its members reconnect with it, and it deletes the platform's. Then remove
the entry of the retired id from `SYSTEM_INTEGRATIONS`.

`--apply` runs in one transaction, prints `0080: APPLIED — committed.` and exits 1 while one of the
fourteen is left; run again, it writes nothing. Two queries say the same before and after:

```sql
-- 0 once applied
SELECT count(*) FROM packages WHERE org_id IS NULL
  AND id IN ('@appstrate/airtable', '@appstrate/calendly', '@appstrate/canva', '@appstrate/dropbox',
    '@appstrate/fathom', '@appstrate/firecrawl', '@appstrate/github', '@appstrate/google-calendar',
    '@appstrate/google-sheets', '@appstrate/intercom', '@appstrate/jira', '@appstrate/mailchimp',
    '@appstrate/notion', '@appstrate/stripe');
-- the same count before and after, under the copies' ids
SELECT integration_package_id, count(*) FROM integration_connections GROUP BY 1 ORDER BY 1;
```

Rollback: restore the `pg_dump`. The former archives stay in the storage, which
`scripts/storage-orphans.ts` lists.

## `0081`: the message of an assistant

**Ships in the release after `v1.0.0-beta.77`. Run with the app STOPPED, after `0080` and drizzle
`0156`: the release refuses to boot while an assistant is as a build of `main` created it (the `0081`
entry of `PENDING_DATA_SCRIPTS`). An instance that goes from one release to the next has nothing
pending: no release created an assistant in the former form, and `0078` creates them in this one.**
Staging applies it unattended.

Outside the chat, a build of `main` gave a personal assistant what it was told as two parameters,
`message` and `history`. An agent now takes a message beside its parameters. The script moves:

| What           | From                                | To                                                               |
| -------------- | ----------------------------------- | ---------------------------------------------------------------- |
| Its definition | The two fields of `input`           | A required message, with attachments (`_meta`)                   |
| Its settings   | Values and locks stored for the two | Removed. A stored text goes to the schedules that relied on it   |
| Its schedules  | `input.message`                     | `package_schedules.message`; whatever else the input holds stays |
| Its runs       | `input.message`, `input.history`    | `runs.message`, `runs.message_authored`, `runs.reported_history` |

Each of the two fields is told by the form the platform gave it, and converted on its own. A parameter
of either name in another form is its owner's: it stays, with its values, its lock and what schedules
and runs hold under that name. An assistant whose owner removed or changed both fields takes no message:
it is left, with its schedules and runs, and counted. No other agent is touched, nor its versions,
schedules or runs.

The runs of a deleted assistant are converted too. A blank text is no message. A history that holds a
line other than `{ role: user or assistant, text }` stays whole in the input, and the report counts
these runs. A run whose text and history exceed together the 256 KiB they now share is converted, and
can no longer be run again as it is.

`set -a && . ./.env && set +a && bun scripts/migration/0081-assistant-message.ts [--apply]`; under
PGlite, the database named (`lib/database-target.ts`). `--apply` runs in one transaction and prints
`0081: APPLIED — committed.`; it exits 1, nothing written, if a row would be left. Run again, it changes
nothing. 200,000 runs to convert took 13 s on an embedded database.

Where every assistant was saved by its owner since, the release serves and no deploy runs the script:
they answer in the chat as before, and refuse a message from every other door
(`400 agent_takes_no_message`) until it is run by hand. Read its dry run first: it lists the assistants
and counts the rest. What members wrote meanwhile in exactly the former form is converted too, for
nothing tells it apart: an assistant that declares no message and has one of the two parameters, and a
text `message` or a run's list `history` sent without a message to an assistant that requires one
since, or is deleted. A schedule or a run that has a message is never changed.

**To do by hand.** The report lists the assistants' schedules that have no text, by id. Each run of one
that is on fails with `message_required`: its owner writes the message, or turns it off. A run of another
agent that answered a question with words in a parameter, as a build of `main` took them, starts without
them when it is run again, and nothing says so: its person gives them again in a run that continues it.
An inline run that waits for an answer, and whose manifest names `message_field`, can no longer be
answered (`400 invalid_inline_manifest`): its person cancels it, and launches it again without that
member.

Rollback: restore the `pg_dump`. An older build reads none of the columns the script writes.

## Before the upgrade: what a required file will refuse

The release refuses a launch that leaves a required file field without a file, where
`v1.0.0-beta.77` started the agent without it (#2964). This query is for PostgreSQL and only reads: run
it on the database of `v1.0.0-beta.77`, before any migration, while the app serves. An instance on an
embedded database skips it: a refused launch names the file it lacks.

```sql
WITH definition AS (
  SELECT id, org_id, ephemeral, 'draft' AS version, draft_manifest #> '{input,schema}' AS schema
  FROM packages WHERE type = 'agent'
  UNION ALL
  SELECT p.id, p.org_id, false, v.version, v.manifest #> '{input,schema}'
  FROM packages p JOIN package_versions v ON v.package_id = p.id WHERE p.type = 'agent'
), required AS (
  SELECT d.*, name, schema -> 'properties' -> name AS field
  FROM definition d, jsonb_array_elements_text(
    CASE jsonb_typeof(schema -> 'required') WHEN 'array' THEN schema -> 'required' END) name
), file_field AS ( -- a `uri` that has a media type, alone or as the items of a list
  SELECT id, org_id, ephemeral, version, name
  FROM required, LATERAL (VALUES (field), (CASE
    WHEN 'array' IN (field ->> 'type', field -> 'type' ->> 0)
    THEN COALESCE(field -> 'items' -> 0, field -> 'items') END)) form(node)
  WHERE node ->> 'format' = 'uri'
    AND COALESCE(node -> 'contentMediaType', 'null') NOT IN ('null', 'false')
)
SELECT f.org_id, CASE WHEN f.ephemeral THEN 'inline runs' ELSE f.id END AS agent, f.version,
  array_agg(DISTINCT f.name) AS required_files,
  array_agg(DISTINCT concat_ws(' ', s.id, COALESCE(NULLIF(s.version_override, ''), 'latest'),
    CASE WHEN s.enabled THEN 'on' ELSE 'off' END)) FILTER (WHERE s.id IS NOT NULL) AS schedules,
  count(DISTINCT r.id) AS runs_without_a_file
FROM file_field f
LEFT JOIN package_schedules s ON s.package_id = f.id
LEFT JOIN runs r ON r.package_id = f.id AND r.version_ref = f.version
  AND r.started_at >= now() - interval '90 days'
  AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE jsonb_typeof(r.input -> f.name)
    WHEN 'array' THEN r.input -> f.name ELSE jsonb_build_array(r.input -> f.name) END) file
    WHERE file NOT IN ('null', '""'))
GROUP BY 1, 2, 3 ORDER BY runs_without_a_file DESC, agent, version;
```

One row per draft or published version that requires a file, one per organization for its inline runs:

- `runs_without_a_file` counts its runs of the last 90 days that began without one: launches the
  release would refuse. A run of a draft is judged on the draft as it is today, even if the draft it
  ran required no file; a run whose definition is gone (a deleted agent or version, an inline run past its
  retention) is not counted.
- `schedules` are the agent's, each with the version it names, or `latest`, the last published, if none.
  They cannot give a file: those that run the row's version will fail with the reason, and stay on,
  unless the space or the organization stores a value for the field, which the query does not read.

Tell the owner of each agent listed. They publish a version where the field is optional when the agent
can work without it, or their callers send the file.

## Drizzle `0132` to `0134` (no data script)

None of the three needs a script: boot applies them. Take the `pg_dump` before the deploy all the
same, because two of them are one-way.

| Migration | What it does                                                                                                                                                                                                | Rollback                                                                                                                                                                                                    |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0132`    | Creates `org_integration_pins` and `org_integration_defaults`, the organization's level that team spaces inherit (#2653), and renames `integration_org_defaults` to `space_integration_defaults`. DDL only. | **One-way at boot**: the beta.75 image reads `integration_org_defaults` by name, so every space default read fails after the rename. Restore the `pg_dump`. SQL or BI reading the old name must be updated. |
| `0133`    | Adds the nullable `integration_connections.reconnected_at` (#2673). No backfill: `NULL` means no reconnection was recorded.                                                                                 | Reversible: an older image ignores the column.                                                                                                                                                              |
| `0134`    | Drops `integration_oauth_clients.space_id` and its foreign key. Refuses first, naming `0070` at tag `v1.0.0-beta.75`, while a client still holds a space.                                                   | **One-way at boot**: the beta.75 image reads the column. Restore the `pg_dump`.                                                                                                                             |

## The split

`packages/db/drizzle/*.sql` describes schema shape, is replayed on every
database at boot forever, and is reviewed as a permanent contract; a script
here fixes data once, on the deployments that need it, and is reviewed as an
operational task.

The two legitimate overlaps — a backfill that is the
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

## Log

One row per script, those deleted from this directory included: the record of what ran and on how many
rows.

| #    | date                | what                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | rows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---- | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0001 | 2026-08-26          | `files.id` `doc_` → `file_` and every reference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 521 / 25 / 64 / 59                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 0002 | 2026-08-26          | `chat_messages`: `document://file_` → `appfile://file_`, finishing 0001's write 4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 59                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 0003 | 2026-08-28          | `app_` → `spc_` space ids (+18 FK columns), `applications:*` scopes, `end_user:` realms, `level` vocabulary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 10750 id rows (33 `spaces` + 10717 across the 18 columns) / 32 scopes / 1+1 realms / 16 reasons / 1 `level`; 17 FKs dropped + restored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 0004 | not applied         | OAuth `resources` columns on a watermark-drifted database ([section](#0004-oauth-resources-columns-on-a-drifted-database))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | unmeasured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0005 | 2026-08-28          | AFPS `delivery.http.prefix`: bare auth scheme → separator-carrying (`"Bearer"` → `"Bearer "`), both manifest stores — **one deploy with the `integrationManifestSchema` (1d) gate**; run it FIRST, both spellings render alike under the old code                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 126 `package_versions` / 77 `packages.draft_manifest`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0007 | not applied         | skills: quote the `description:` lines `yaml` cannot parse, so their drafts are savable again under the SKILL.md frontmatter gate — **run after deploying the gate**; `.ts`, dry-run by default, `--apply` to write                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 17 of 66 skills fixable, 3 need a manual edit (2 `name`, 1 over-long description) — counted on production, NOT rehearsed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 0008 | 2026-09-17          | org role `viewer` → `guest` + an explicit `viewer` `space_members` row in every space that exists; pending invitations and legacy OAuth signup clients carry the same current-space snapshot — **run between drizzle `0056` and bringing the new version up**; viewers are locked out in between                                                                                                                                                                                                                                                                                                                                                                                                           | unmeasured — the script prints before/after counts and aborts if any survives. This deployment ran it on nothing: production held 2 viewer members (2 orgs, 1 space each) and 2 accepted viewer invitations on 2026-09-09, moved off `viewer` by hand so the whole rollout could ship as one release. **Ran in the beta.58 window.** Read back 2026-09-18: 0 `viewer`, 2 `guest` — the end state this file shares with `0012` and `0017`; the per-script counts it printed were not captured                                                                                                                                                                                                                 |
| 0009 | not needed          | `org_invitations`: cancel older duplicate pending rows per (org, email) so drizzle `0056` can create `uq_org_invitations_pending` — **run before the drizzle batch when the rollout pre-flight counts any**; a duplicate pair needs two creates that raced                                                                                                                                                                                                                                                                                                                                                                                                                                                 | unmeasured — prints the duplicate-pair count before/after, after must be 0. **Not run.** Its precondition, `uq_org_invitations_pending`, exists — and the batch that creates it applies in ONE transaction, so it could not have committed had the pre-flight counted a duplicate                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 0010 | 2026-09-17          | the billing module's billing tables out of the database it used to run on and into the platform database, under the `drizzle.ee_migrations` journal — **run with the platform stopped, before deploying the release that moves the module in-tree**; the source prefix is detected and its level READ from its own journal (`cloud_*` at `0003` is production's), reads `EE_SOURCE_DATABASE_URL` + `DATABASE_URL`, `.ts`, dry-run by default, `--apply` to copy. A target the module has already booted against is NOT a problem: the watermark `init()` seeds in `ee_billing_cursor` is replaced by the source's                                                                                          | unmeasured — prints the per-table source/target counts and exits non-zero on any mismatch; refuses a mixed prefix, a source below `0003` or with no journal, an unknown `ee_`/`cloud_` table, a source-only column, or a target holding billing rows in any table but the seeded cursor (exit 1, nothing written), so a second `--apply` refuses rather than double-counting. That last refusal prints both sides' counts and never tells anyone to empty a database — the source is the only record of what was copied. **Ran in the beta.58 window**, and it is the release's one irreversible step. Read back 2026-09-18: `drizzle.ee_migrations` at 8, 31 `ee_billing_accounts`, 717 claimed ledger rows |
| 0011 | 2026-09-17          | `oauth_clients.self_service` set from the `metadata` JSON key `selfService`, which drizzle `0057` leaves behind when it adds the column — **run after the drizzle batch**, which the API refuses to boot past until this has run; rows whose `metadata` is not valid JSON are skipped, not rewritten                                                                                                                                                                                                                                                                                                                                                                                                       | unmeasured — prints the count it will fold before and after, after must be 0. **Ran, or had nothing to fold.** Read back 2026-09-18: 0 `oauth_clients` rows left NULL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0012 | 2026-09-17          | `org_invitations` reading `viewer` with a status other than `pending` — the history `0008` deliberately leaves alone — mapped to `guest`, so drizzle `0059` can recreate the type without the value; **run right after `0008`**                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | unmeasured — prints the history and pending counts before and after, history after must be 0. **Ran in the beta.58 window.** Read back 2026-09-18: 0 rows read `viewer`, in history or pending                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 0013 | 2026-09-17          | `org_models`: keep the oldest un-aliased row per (org, credential, model), repoint `organizations.default_model_id` / `space_packages.model_id` / `package_schedules.model_id_override` / `llm_usage.model` at it and delete the younger copies, so drizzle `0062` can create `uq_org_models_unaliased_binding` — **run before the drizzle batch when its pre-flight counts any**; a duplicate needs two `POST /api/models` for the same pair                                                                                                                                                                                                                                                              | prints the duplicate-binding count before/after (after must be 0) and the four dangling-reference counts (all must be 0). **Ran in the beta.58 window**, before the drizzle batch that creates `uq_org_models_unaliased_binding`: 1 duplicate binding removed. Read back 2026-09-18: the index exists                                                                                                                                                                                                                                                                                                                                                                                                        |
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
| 0033 | 2026-10-07          | user-owned shared connections whose owner no longer reaches the space (left the organization, removed, demoted, the space closed) unshared with the service's predicate, every organization in one transaction — **run FIRST in the window, app container stopped, before `0032`**; `.ts`, dry run by default, `--apply` to commit                                                                                                                                                                                                                                                                                                                                                                         | rehearsed 2026-10-07 on a production dump: 1.5 s — prints the database it is connected to and every id it unshares; idempotent, a second run prints 0. **Ran in the beta.65 window**: 0 unshared                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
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
| 0055 | not yet             | chat file reads brought to receipts; superseded by `0074` ([section](#0055-chat-file-reads-brought-to-receipts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | unmeasured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0056 | not yet             | refresh tokens marked by an administrative revocation (`revoked IS NOT NULL AND rotated_at IS NULL`: member exit, password change, `0019`, `/oauth2/revoke`, sign-out of non-`offline_access` tokens) deleted, access tokens through the `refresh_id` cascade, rotated-out rows kept (#2325) — **run once after the release that deletes instead of marking; the app may keep running**                                                                                                                                                                                                                                                                                                                    | prints marked_to_delete / rotated_kept / live_kept, deleted, and left (must be 0); a second run deletes 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 0057 | not yet             | Repair a run notification’s space where its organization, run and recipient agree, before copying recipient read state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | On an isolated beta.68 restore with one deliberately incorrect space, the preflight went from 1 to 0 and the recipient read marker survived 0113 and 0052 on PostgreSQL 16.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 0058 | 2026-11-29          | `model_provider_credentials.needs_reconnection` set to `true` on the credentials whose blob is flagged and whose column (added by drizzle `0114`, defaulting to `false`) is not, since the blob's flag is no longer read (#2411, #2437) — **run after drizzle `0114` and BEFORE the app starts**: run before upgrading past the floor `v1.0.0-beta.74`, nothing checks it at boot; `.ts`, dry run by default, `--apply` to write                                                                                                                                                                                                                                                                           | dry run lists the rows and the three counts; `--apply` flags them in one transaction, exits 1 unless none is left; an unreadable blob is listed and left; a second run finds nothing. **Ran in the beta.72 window**: 14 credentials flagged                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 0059 | 2026-11-29          | organization packages in a personal space with no offer to the organization: an enabled integration kept by an `available` offer (audited `package.offered_to_org`), every other row deleted with its enabled schedules disabled `package_removed` (audited `package.unshared`), then the `package_shared` notifications deleted and `notifications_type_valid` validated (#2428) — ran after drizzle `0117`, before the app started (beta.74's boot guard); deleted, at tag `v1.0.0-beta.74`                                                                                                                                                                                                              | offers created, rows kept by an offer, rows deleted and schedules disabled (each printed), notifications deleted, in one transaction rolled back on a dry run; a second `--apply` writes nothing. **Ran in the beta.72 window**: 7 rows and 2 notifications (the split by kind was not recorded)                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0060 | 2026-11-29          | `org_settings.personal_space_role` (a preset key) moved into `organizations.personal_space_preset_role`, then the key removed (#2437) — **run after drizzle `0118` and BEFORE the app starts**: run before upgrading past the floor `v1.0.0-beta.74`, nothing checks it at boot; `.ts`, dry run by default, `--apply` to write                                                                                                                                                                                                                                                                                                                                                                             | each organization printed with the column's new value, in one transaction rolled back on a dry run; a second `--apply` writes nothing. **Ran in the beta.72 window**: 0 organizations                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0061 | not yet             | stored chat tool parts brought to the current stamps; superseded by `0074` ([section](#0061-stored-chat-tool-parts-brought-to-the-current-stamps))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | unmeasured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0062 | 2026-11-29          | every model connection and organization model joined to a model configuration, duplicates merged, `personal_model_credentials` removed (#2451) — **run after drizzle `0119`, BEFORE the app starts** (boot guard); dry run by default                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | per-organization report; `--apply` exits 1 unless none is left. **Ran in the beta.72 window**: 23 connection changes; 5 models without a connection, left unpinned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 0063 | 2026-12-04          | `auths.<key>.default_scopes` renamed to `required_scopes` in the draft and the published manifests of every organization integration (#2499) — run after drizzle `0121`, before upgrading past the floor `v1.0.0-beta.74`; nothing checks it at boot now; dry run by default, `--apply` to write                                                                                                                                                                                                                                                                                                                                                                                                           | the dry run lists the rows per store; a second `--apply` rewrites none. **Ran in the beta.74 window**: 43 published versions and 28 drafts rewritten; a second `--apply` rewrote none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 0064 | 2026-12-04          | connections pinned to a `SYSTEM_INTEGRATIONS` client id flagged `needs_reconnection` (cause `unrefreshable`): a platform client is used through the row that adopts it, so that id names no client any more (#2505) — **run after drizzle `0122`, before upgrading past the floor `v1.0.0-beta.74`**: beta.74 refused to boot while one was unflagged; nothing checks it at boot now; `.ts`, dry run by default, `--apply` to write                                                                                                                                                                                                                                                                        | each connection printed with its integration and the platform client id, in one transaction rolled back on a dry run; a second `--apply` writes nothing. **Ran in the beta.74 window**: 29 connections flagged; a second `--apply` flagged none                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 0065 | 2026-12-04          | every OAuth client default made explicit: flagged space clients and the old oldest-client fallbacks become choices in `space_packages.oauth_client_defaults` (a space where the integration is not placed gets none, counted), an org tier with manual clients and none flagged flags its oldest, space flags are cleared — ran after drizzle `0125` (beta.74's boot guard); drizzle `0128` refuses to apply while a space-tier client still carries the default flag; deleted, at tag `v1.0.0-beta.74`                                                                                                                                                                                                    | every choice, org flag and unwritten choice printed, in one transaction rolled back on a dry run; a second `--apply` writes nothing. **Ran in the beta.74 window**: 41 choices from flags, 7 by the fallback, 6 placement rows written, 41 space flags cleared; a second `--apply` wrote nothing                                                                                                                                                                                                                                                                                                                                                                                                             |
| 0066 | not yet             | the `display_name` key of an `integration_tools_review` notice's payload renamed `integration_name`, the key the other integration notices use (#2562) — **display only, not a boot guard**: run AFTER the release; until it has run, such a notice shows the integration's package id; `.sql`, idempotent                                                                                                                                                                                                                                                                                                                                                                                                 | prints the count renamed; a second run renames none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 0067 | not yet             | chat resume turns brought to the typed resume; superseded by `0074` ([section](#0067-chat-resume-turns-brought-to-the-typed-resume))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | unmeasured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0068 | not yet             | `connection_request_recipients.fulfilled_at` stored for the recipients a connection already covered before the column existed, through `settleRecipients` (`apps/api/src/services/connection-requests.ts`) for every organization with connection requests — **display and scope-set deletion only, not a boot guard**: run AFTER the release, the platform may keep running; until it has run, covered recipients read `pending` and their scope set cannot be deleted; `.ts`, dry run by default, `--apply` to write                                                                                                                                                                                     | dry run prints the organizations and the recipients without `fulfilled_at`; `--apply` prints how many were settled and how many remain (not covered); a second run settles none. Counts unmeasured: rehearse on a restored dump                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 0069 | 2026-12-10          | Prepares the space reach (#2569, #2578) — ran with the release's image, app stopped, before drizzle `0128`, which refuses to apply until it has; deleted, at tag `v1.0.0-beta.75`, with its Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | printed per step. **Ran in the beta.75 window**: 4 `available` offers turned `on_by_default`, 46 switched-off rows written, 68 connections widened to the organization                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 0070 | 2026-12-10          | Settles the space reach (#2569) — ran after drizzle `0128`, before the app started (beta.75's boot guard); drizzle `0134` drops `integration_oauth_clients.space_id` and refuses to apply while a client still holds a former space tier; deleted, at tag `v1.0.0-beta.75`, with its Detail                                                                                                                                                                                                                                                                                                                                                                                                                | printed per step. **Ran in the beta.75 window**: 2 explicit placements turned offer rows, 24 shares deleted, 49 space-tier clients settled (0 in a personal space), 0 rows left                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 0071 | 2026-12-21          | `@appstrate/sandbox` declared on every stored agent; boot guard ([section](#0071-declare-the-sandbox-on-every-stored-agent))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0072 | not yet             | run notice links moved to the Work frame; superseded by `0074` ([section](#0072-chat-run-notice-links-moved-to-the-work-frame))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0073 | 2026-12-21          | space tool approvals and repeated review notices deleted, before drizzle `0135` ([section](#0073-tool-approvals-at-the-organization-alone))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0074 | 2026-12-21          | conversations converted to the transcript; boot guard ([section](#0074-one-transcript))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0075 | 2026-12-21          | run proxy selection retired; boot guard ([section](#0075-run-proxy-selection-retired))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0076 | not yet             | a personal space for every member; boot guard ([section](#0076-a-personal-space-for-every-member))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0077 | not yet             | stored `run_and_wait` calls renamed `start_run`; display only ([section](#0077-run_and_wait-calls-renamed-start_run))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0078 | not yet             | chat messages converted to runs of their author's assistant; boot guard ([section](#0078-chat-messages-as-runs))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0079 | not yet             | `call_integration_tool` taken out of agent drafts; boot guard ([section](#0079-the-direct-call-out-of-agent-drafts))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | UNMEASURED                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 0080 | not yet             | `@appstrate/airtable`, `@appstrate/calendly`, `@appstrate/canva`, `@appstrate/dropbox`, `@appstrate/fathom`, `@appstrate/firecrawl`, `@appstrate/github`, `@appstrate/google-calendar`, `@appstrate/google-sheets`, `@appstrate/intercom`, `@appstrate/jira`, `@appstrate/mailchimp`, `@appstrate/notion` and `@appstrate/stripe` handed to the organizations that use them; boot guard ([section](#0080-the-retired-api-integrations))                                                                                                                                                                                                                                                                    |
| 0081 | not yet             | what personal assistants are told moved from their parameters to their message; boot guard ([section](#0081-the-message-of-an-assistant))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
