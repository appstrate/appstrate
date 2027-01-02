# Appstrate CLI — Agent Quickstart

You are an AI coding agent (Claude Code, Cursor, Codex, Gemini CLI, …) and a human has asked you to drive an Appstrate instance. This file is your operating manual. Read it once, then rely on `appstrate --help` and `appstrate openapi` at runtime.

## Mental model

Appstrate is a platform for running autonomous AI agents, with a sandbox for the ones that execute code. Its REST API is the single source of truth, fully documented in OpenAPI 3.1 (never quote an endpoint count — ask the instance: `appstrate openapi list --json | jq length`). The `appstrate` CLI is a thin, authenticated wrapper around that API:

- **`appstrate api`** — `curl`-compatible HTTP passthrough. Replace `curl https://app/api/x` with `appstrate api /api/runs`. The CLI injects `Authorization: Bearer <jwt>` + `X-Org-Id` + `X-Space-Id` from the OS keyring; you never see the bearer. Headless alternative: when `APPSTRATE_API_KEY` (+ `APPSTRATE_INSTANCE`) is set, that `apst_…` key is the bearer instead, no profile is needed, and the key's own org and space apply — no `X-Org-Id` / `X-Space-Id` is injected.
- **`appstrate openapi`** — schema explorer. `list` + `show` + `export` let you discover the available endpoints without dumping the whole spec into your context window.
- **`appstrate org`** — pin which organization the profile targets (`X-Org-Id`).
- **`appstrate space`** — pin which space the profile targets (`X-Space-Id`). Required for space-scoped routes (agents, runs, schedules, …).
- **`appstrate login` / `logout` / `whoami` / `token`** — session management.
- **`appstrate run`** — launch an agent, with a message and files if it takes them, and follow it to its end.
- **`appstrate packages`** — pull a package into a folder, edit it, push and publish it.

Everything else the user asks for, such as managing webhooks or schedules, is `appstrate api <METHOD> <path>` plus a JSON body. The CLI never hides endpoints from you. All commands: [`README.md`](./README.md#commands).

## First call — from zero to a triggered run

Run these commands in order. Steps 1 to 6 are safe to repeat. Step 7 starts a new run each time.

```sh
# 1. Is the CLI authenticated? (exits non-zero if not)
appstrate whoami

# 2. If not authenticated — RFC 8628 device flow. Prints a code + URL;
#    the human approves in a browser, then the CLI stores JWT + refresh
#    token in the OS keyring. Tokens refresh transparently on 401.
appstrate login --instance https://app.example.com

# 3. Confirm which org is pinned (X-Org-Id sent on every call)
appstrate org current

# 3b. Confirm which space is pinned (X-Space-Id sent on every call).
#     Space-scoped routes (agents, runs, responses, schedules, api-keys,
#     notifications, packages, integrations, connection-requests, end-users,
#     uploads, files) require this.
#     Not webhooks: `/api/webhooks` carries its own `spaceId` field and is
#     absent from SPACE_SCOPED_PREFIXES.
#     `login` cascades into the default space
#     automatically, so this usually already prints a value.
appstrate space current

# 4. Discover the "runs" domain. --json produces compact, greppable output.
appstrate openapi list --tag runs --json

# 5. Inspect the operation you want. --json returns the fully dereferenced
#    schema (request body, responses, all $refs inlined) — ideal for
#    building a request body without re-fetching the schema.
appstrate openapi show runAgent --json

# 6. List existing agents, pick one. The response is a Stripe-style
#    envelope — `{ object, data, hasMore }` — so iterate `.data[]`, not
#    `.[]`. Each item carries `id` (already `@scope/name`), `display_name`
#    and `scope`; there is no `name` or `slug` field.
appstrate api GET /api/agents | jq '.data[] | {id, display_name, scope}'

# 6b. See what that agent takes. `message` is what you say to it for one run,
#     beside its parameters. `null`: it takes none, and refuses one. Otherwise
#     `required` tells whether it refuses to start without one, `attachments`
#     whether files may come with it. `input.schema` describes the parameters.
#     `version=published` reads the version a launch runs by default.
appstrate api GET '/api/packages/agents/@acme/email-sorter?version=published' \
  | jq '{message, input: .input.schema}'

# 7. Trigger a run. The route is keyed by the scoped package name, NOT by
#    an opaque id — `POST /api/agents/{scope}/{name}/run`, with the `@`
#    part of the scope segment. -d @file / -d @- / -d '{"…"}' all work
#    like curl. Leave `message` out for an agent that takes none.
echo '{"message": {"text": "Sort my unread mail"}, "input": {"mailbox": "work"}}' \
  | appstrate api POST '/api/agents/@acme/email-sorter/run' -d @-
```

**That POST is fire-and-forget**: it returns `201` with the created run resource as JSON (`id`, `status`, `model_label`, …) and nothing streams from it. Wait for the outcome with a long-poll on the run:

```sh
# Holds the request until the run is terminal, at most 55 s. A non-terminal
# `status` in the reply means the wait ran out: issue the same call again.
appstrate api GET '/api/runs/run_cm1abc123def456?wait=true'
```

`input_required` is a terminal status too: the run ended on a question its agent asks, with no result to use. Read the question in the run's transcript (the `tool_call` part marked `question` that got no response), and never report such a run as done or failed.

The realtime SSE streams (`GET /api/realtime/runs/{id}`, `GET /api/realtime/transcript`) are not reachable with the CLI's session credential: they authenticate with a browser cookie or an API key in `?token=`, and do not read the `Authorization` bearer the CLI sends. Page through the run's transcript with `GET /api/runs/{id}/transcript` instead (recipe below) — what `appstrate run --remote` does to print a run as it goes.

## Rules of engagement

1. **Discover before you POST.** Always run `appstrate openapi show <operationId> --json` before constructing a request body. Schemas change; your training data lies.
2. **Never hard-code tokens.** If you find yourself writing `Authorization: Bearer …`, you've failed the design. The CLI owns the bearer; you just call `appstrate api`.
3. **Never print tokens.** `appstrate token` returns metadata only — never the plaintext. Do not try to extract tokens from the keyring.
4. **Respect the org + space boundaries.** `X-Org-Id` and `X-Space-Id` are auto-injected from the pinned profile. To operate on a different org, run `appstrate org switch <slug-or-id>` (the space pin cascades automatically). To operate on a different space within the same org, run `appstrate space switch <id>`. Do not forge either header.
5. **Fail fast on auth drift.** If `whoami` exits non-zero mid-session, STOP and tell the human to re-run `appstrate login`. Do not retry blindly.
6. **Use `--profile <name>` for multi-instance.** `--profile dev` / `--profile prod` pick a keyring entry + instance URL pair (with `APPSTRATE_API_KEY` set, `appstrate api` takes the instance from `APPSTRATE_INSTANCE` first). Do not hack `~/.config/appstrate/config.toml` by hand.

## Curl → appstrate api mapping (cheat sheet)

Most curl flags work identically (there is no `-N`: response chunks are written through as they arrive). Highlights:

| You want                  | Write                                                        |
| ------------------------- | ------------------------------------------------------------ |
| Method inferred as GET    | `appstrate api /api/runs`                                    |
| POST with JSON body       | `appstrate api POST /api/webhooks -d @body.json`             |
| POST with body from stdin | `echo '…' \| appstrate api POST /api/webhooks -d @-`         |
| Multipart upload          | `appstrate api POST /api/packages/import -F 'file=@pkg.zip'` |
| Custom header (one-off)   | `appstrate api -H 'X-Foo: bar' …`                            |
| Fail on HTTP ≥ 400        | `appstrate api --fail-with-body …`                           |
| Timeout the whole call    | `appstrate api --max-time 30 …`                              |
| Retry with backoff        | `appstrate api --retry 5 …`                                  |
| Status-code only, no body | `appstrate api -w '%{http_code}\n' -o /dev/null …`           |
| Follow redirects          | `appstrate api -L …` (any host, see below)                   |

**Differences from curl** (intentional, security-driven):

- No `-u / --user` — the whole point is that you never see the bearer.
- Cross-origin URLs are refused (exit 2). Use plain `curl` if you genuinely need to hit a non-Appstrate host.
- Cookie-jar files (`-b file.txt`) are refused. Literal `-b 'k=v'` works.
- `-L` follows a redirect to whatever host `Location` names. A cross-origin hop drops `Authorization` and `Cookie` but still forwards your `-H` headers and `X-Org-Id`/`X-Space-Id`.
- `-d` / `--data-urlencode` do NOT auto-set `Content-Type: application/x-www-form-urlencoded`. Add `-H 'Content-Type: …'` explicitly.

Full table and exit codes: [`apps/cli/README.md#appstrate-api`](./README.md#appstrate-api).

## Common recipes

**Create a local instance from scratch (human runs this, not you):**

```sh
curl -fsSL https://get.appstrate.dev | bash    # drops CLI on PATH + runs install
```

**Send files to an agent (its `message.attachments` is `true`):**

```sh
# Uploads each file, launches the run with their addresses and follows it to its
# end. Without --message, the files are the message. --local refuses --attach.
appstrate run @acme/email-sorter --message "Sort these" --attach ./may.pdf --attach ./june.pdf
```

**Trigger an inline run (ephemeral agent, no persistent package):**

```sh
appstrate openapi show POST /api/runs/inline --json    # the body: manifest and prompt are required
appstrate api POST /api/runs/inline -d @run.json
```

**Name the connection a run uses (answer to `409 missing_integration_connection` / `must_choose_connection`):**

```sh
# `appstrate run` prints each candidate under the refused integration — label,
# account, yours or shared, needs reconnection — with the flag that names it.
# Which account to use is the human's call: show them the list, then pass
# their choice. Repeat --connection for another integration. Several values for
# one integration form its set under --remote; a run executed locally binds one
# connection per integration.
appstrate run @acme/email-sorter --connection @acme/gmail=<connection-id>

# Through the API the same choice is `connection_overrides` on the launch body
# (always an array), and the 409's `errors[].candidate_connections` is the list.
# Where an admin imposes connections on the integration (an admin pin or an
# enforced org default) they are always bound, whatever you pass: the override
# then names additions only (`[]` means no addition, never no connection), and
# one naming a connection outside a set that allows none is refused with
# `override_outranked`. The imposed set plus an addition can be a set of
# several, which a run executed locally refuses (`remote_binds_one_connection`).
echo '{"connection_overrides": {"@acme/gmail": ["<connection-id>"]}}' \
  | appstrate api POST '/api/agents/@acme/email-sorter/run' -d @-
```

**Call a third-party API with a connection's credentials (credential proxy):**

```sh
# The platform injects the credentials server-side; you never see them. Two
# permissions govern it, and `credential-proxy:call` implies
# `credential-proxy:call-own`:
#   - for a run (X-Run-Id): `credential-proxy:call`, the connections that run
#     bound. This is what a locally executed `appstrate run` does when its run is
#     registered on the instance (--report, on by default with a profile or an
#     API key). Launching runs (`agents:run`) does not include it.
#   - outside a run: with `credential-proxy:call`, the connections usable in the
#     space: yours and those shared into it, under its org defaults. A shared
#     connection is used when you name it (X-Connection-Id) or an org default
#     designates it. With `credential-proxy:call-own` alone, YOUR OWN
#     connections only: a connection another member shared, or an integration
#     under an enforced org default (403 call_permission_required), takes
#     `credential-proxy:call`, or an agent run the platform executes; a call
#     for a run is refused.
#     `appstrate run --report=false` calls this way, and so does a call you make
#     yourself, below.

# What a call outside a run would accept, in the pinned space: your connections,
# and with `credential-proxy:call` those shared into the space (`owned_by_actor:
# false`). An entry with `call_permission_required` or `needs_reconnection` set
# would still be refused. The list holds no credential value: where an
# `authorized_uris` entry reads `{$credential.<field>}`, write `{{<field>}}` at
# that place in X-Target and the platform fills it in. A `{{<field>}}` works
# anywhere in X-Target, for an API that wants its key in the URL path.
appstrate api GET /api/credential-proxy/connections \
  | jq '.data[] | {integration_package_id, connection_id, label, owned_by_actor, authorized_uris, call_permission_required}'

# One call: integration and target ride in headers, the method and the body are
# the upstream's. X-Session-Id is a UUID v4 you choose (it scopes the cookie jar).
# With several connections of one integration to choose from, or to use a shared
# one, add `-H 'X-Connection-Id: <id>'`.
# Each call is journaled: the connection's owner, and whoever holds
# `integrations:configure` in the space, can read who called what.
appstrate api GET /api/credential-proxy/proxy \
  -H 'X-Integration-Id: @acme/gmail' \
  -H 'X-Target: https://gmail.googleapis.com/gmail/v1/users/me/profile' \
  -H "X-Session-Id: $(uuidgen)"
```

**List runs for a space, filter by status:**

```sh
appstrate api GET '/api/runs?status=success&limit=20' | jq '.data[]'
```

**Tail a run's transcript** (its messages, tool calls and steps, in order):

```sh
appstrate api GET '/api/runs/run_xyz/transcript' | jq '.data[]'
# Next poll: only the entries after the last `id` you printed. `hasMore: true`
# means a full page: ask for the next one at once.
appstrate api GET '/api/runs/run_xyz/transcript?after=<last-id>' | jq '.data[]'
```

**Replace an API key** (there is no rotate: create the new key, switch to it, revoke the old one):

```sh
appstrate openapi show createApiKey --json     # confirm the body shape
appstrate api POST /api/api-keys -d @key.json  # the plaintext key is shown once, in this response
appstrate api DELETE /api/api-keys/<old-key-id>
```

## Escalation

If you hit any of the following, stop and surface the issue to the human instead of guessing:

- `401 unauthorized` after `whoami` passed — the refresh token family was revoked; `appstrate login` needed. With `APPSTRATE_API_KEY` set, the key itself was rejected instead: the human must supply a valid one.
- `403 forbidden` — the pinned org doesn't have permission. Offer `appstrate org switch` or ask which org to use.
- A `403` from `/api/credential-proxy/*` — a call the human's role does not allow. Do not look for another route to the credentials; tell the cases apart by the exact `detail`:
  - `Insufficient permissions: credential-proxy:call-own required`, with or without `X-Run-Id`: the role holds neither permission and cannot use the proxy at all. `--report=false` does not help; launch the agent on the platform (`POST /api/agents/{scope}/{name}/run`).
  - `Insufficient permissions: credential-proxy:call required to call the credential proxy for a run (X-Run-Id)` (a run registered by `appstrate run`): the role holds `credential-proxy:call-own` without `credential-proxy:call`. Run with `--report=false` to reach the human's own connections outside a run, or ask a space admin for `credential-proxy:call`.
  - `403 call_permission_required`: the role holds `credential-proxy:call-own` without `credential-proxy:call` and an enforced org default governs the integration; ask a space admin for `credential-proxy:call`, or launch the agent on the platform.
- `400 Space context required` — the profile has no `spaceId` pinned. Run `appstrate space current` to check, then `appstrate space switch` (or surface the error — the cascade at login should have handled this).
- `404 Space '<id>' not found in this organization` — stale space pin from a previous org. Run `appstrate space switch` under the current org.
- `404 not found` on an operationId that `openapi list` shows — the instance version is older than the CLI. Ask the human to upgrade.
- `This CLI is not registered on the target instance` — the instance has no CLI OAuth client: it does not load the `oidc` module, or its version differs. Tell the human; do not patch around it.
- `400 runner_protocol_mismatch` from `appstrate run` — the CLI reports runs in another protocol version than the instance. Ask the human to run `appstrate self-update`; if the CLI is already current, the instance is older than the CLI and must be upgraded.

## Pointers

- CLI reference (full flag tables, write-out variables, exit codes): [`apps/cli/README.md`](./README.md)
- OpenAPI spec (live): `GET /api/openapi.json` on the pinned instance, or `appstrate openapi export -o schema.json`
- Repo overview for contributors (not instance users): [`AGENTS.md`](../../AGENTS.md) at the repo root
