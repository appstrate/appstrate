# Appstrate CLI

`appstrate` is the command-line tool of [Appstrate](https://github.com/appstrate/appstrate). It installs and operates an instance, signs you in to any instance, and drives its API from a terminal or a script. It runs agents, edits packages in a local folder, and copies your skills into Claude Code and Codex.

This page is the reference: every command, flag and exit code. The [CLI guide](https://docs.appstrate.com/using-appstrate/cli) covers the common cases.

> **Driving this CLI from an AI coding agent?** Read [`AGENTS.md`](./AGENTS.md) first: a zero-to-first-run recipe, rules of engagement, and a `curl` to `appstrate api` cheat sheet.

The source is in [`apps/cli/`](./) of the monorepo. The CLI is versioned with the platform.

## Install

```sh
curl -fsSL https://get.appstrate.dev | bash
```

This downloads the signed binary for your machine (`darwin-arm64`, `darwin-x64`, `linux-x64` or `linux-arm64`) from [GitHub Releases](https://github.com/appstrate/appstrate/releases), verifies it, and puts it at `~/.local/bin/appstrate`. The binary embeds the Bun runtime, so it needs no Node.js.

What happens next depends on the shell:

- In an interactive terminal, the script stops and tells you to run `appstrate install`.
- Unattended (`bash -s -- --yes`, `CI=true`, or stdout not a terminal), it runs `appstrate install --yes` itself.

The installer script reads these variables:

| Variable                 | Effect                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `APPSTRATE_NO_LAUNCH=1`  | Install the CLI only, in every case.                                                                                                    |
| `APPSTRATE_VERSION`      | Pin a release (`1.2.3` or `v1.2.3`). Default: the release the served script is pinned to. `latest` follows the signed channel manifest. |
| `APPSTRATE_BIN_DIR`      | Install location (default `~/.local/bin`).                                                                                              |
| `APPSTRATE_FORCE_DUAL=1` | Install even though another `appstrate` is already on your `PATH`.                                                                      |

The channel manifest is `https://get.appstrate.dev/channels/latest.json`, signed with minisign.

**Windows.** Run the one-liner inside WSL2, which uses the `linux-x64` binary. With Bun on native Windows, use `bunx appstrate install`.

**Other routes**

```sh
curl -fsSL https://get.appstrate.dev/verify.sh | bash   # verify the installer script, then run it
bun install -g appstrate                                # with Bun 1.3.9 or later
bunx appstrate install                                  # run once without installing
```

[Verify the installer](../../examples/self-hosting/README.md#verify-the-installer) explains the minisign signature and the SLSA build provenance.

## Quick start

```sh
appstrate install                                  # set up a local instance (skip if you have one)
appstrate login --instance http://localhost:3000   # sign in
appstrate api GET /api/agents                      # call the API
appstrate run @acme/triage                         # run an agent on the instance
```

## Commands

| Command                                                                          | Purpose                                                     |
| -------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [`install`](#appstrate-install)                                                  | Install an instance: locally (Tier 0) or as a Docker stack. |
| [`start`, `stop`, `restart`, `logs`, `status`, `uninstall`](#lifecycle-commands) | Operate an installed Docker stack.                          |
| [`login`](#appstrate-login), [`logout`](#appstrate-logout)                       | Open and revoke a session.                                  |
| [`whoami`](#appstrate-whoami), [`token`](#appstrate-token)                       | Check the identity and the stored tokens.                   |
| [`org`](#appstrate-org), [`space`](#appstrate-space)                             | List, switch or create the pinned organization and space.   |
| [`api`](#appstrate-api), [`openapi`](#appstrate-openapi)                         | Call the REST API and explore its schema.                   |
| [`run`](#appstrate-run)                                                          | Run an agent, on the instance or on your host.              |
| [`models list`](#appstrate-models-list)                                          | List the model presets of an instance.                      |
| [`packages`](#appstrate-packages--pull-status-push-publish)                      | Edit a package in a local folder, push it, publish it.      |
| [`code sync`](#appstrate-code-sync)                                              | Copy your spaces' skills into Claude Code and Codex.        |
| [`self-update`](#appstrate-self-update), [`doctor`](#appstrate-doctor)           | Maintain the CLI itself.                                    |
| [`runner`](#appstrate-runner)                                                    | Install the Firecracker runner daemon on a KVM host.        |

Global flags:

| Flag                   | Effect                                                                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-p, --profile <name>` | Act on this profile (see [Profiles](#profiles)).                                                                                                  |
| `--insecure`           | Allow an instance on plain HTTP that is not loopback. Tokens then travel in clear text: use it on a trusted network only. `APPSTRATE_INSECURE=1`. |
| `-V, --version`        | Print the CLI version.                                                                                                                            |
| `-h, --help`           | Print the help of a command.                                                                                                                      |

---

### `appstrate install`

Installs an Appstrate instance. It asks for a tier, writes a `.env` with generated secrets, starts the stack and opens it in your browser once it answers.

```sh
appstrate install                                  # interactive
appstrate install --tier 2 --yes                   # unattended
appstrate install --tier 0 --dir ~/demo-appstrate
appstrate install --yes --app-url https://appstrate.example.com
```

| Flag                                      | Description                                                                                                                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-t`, `--tier <0\|1\|2\|3>`               | Skip the tier prompt.                                                                                                                                           |
| `-d`, `--dir <path>`                      | Install directory (default `~/appstrate`).                                                                                                                      |
| `--port <port>`                           | Host port (default `3000`, or `APPSTRATE_PORT`).                                                                                                                |
| `--app-url <url>`                         | Public origin of a deployment behind a reverse proxy (or `APPSTRATE_APP_URL`). Turns `TRUST_PROXY` on for a non-local URL. The proxy itself is yours to set up. |
| `-y`, `--yes`                             | Accept the defaults without prompting (or `APPSTRATE_YES=1`): Tier 2 if Docker is there, else Tier 0, in `~/appstrate`.                                         |
| `--force`                                 | Skip the check for another Compose project running under the same name. Back that install's data up first.                                                      |
| `--sandbox-adapter <docker\|firecracker>` | Sandbox backend (default `docker`), or `APPSTRATE_SANDBOX_ADAPTER`. See below.                                                                                  |
| `--runner-url <url>`                      | Firecracker, remote host: URL of an existing runner daemon, such as `https://runner.example.com:3100`.                                                          |
| `--runner-token <token>`                  | Firecracker: bearer token shared with the runner daemon (default: generated).                                                                                   |
| `--host-ip <ipv4>`                        | Firecracker, same host: LAN address on which the daemon and the guests reach the platform (default: detected).                                                  |

Running it again on the same directory upgrades the instance. The secrets, the port and the URL already in `.env` are kept.

**Tiers**

| Tier | Runtime deps | Services                   | Storage    | Notes                                                   |
| ---- | ------------ | -------------------------- | ---------- | ------------------------------------------------------- |
| 0    | Bun          | None (PGlite in-process)   | Filesystem | Evaluation. The CLI offers to install Bun if missing.   |
| 1    | Docker       | PostgreSQL                 | Filesystem | Low-traffic single node. In-memory scheduler / pubsub.  |
| 2    | Docker       | PostgreSQL + Redis         | Filesystem | Recommended default. Adds Redis (BullMQ, rate limiter). |
| 3    | Docker       | PostgreSQL + Redis + MinIO | S3         | Tier 2 plus bundled MinIO object storage.               |

- **Tier 0** fetches the `appstrate/appstrate` source at the CLI's release tag, runs `bun install`, writes `.env`, and starts `bun run dev` as a detached process.
- **Tiers 1 to 3** check `docker info`, write `docker-compose.yml` from the matching [self-hosting template](../../examples/self-hosting/) and `.env`, run `docker compose up -d`, and wait up to 120 seconds for the instance to answer.

**Sandbox backend.** `SANDBOX_ADAPTER` is written on every Docker tier. With `firecracker`, each run's sandbox starts in a microVM on a KVM host that runs the runner daemon ([`appstrate runner`](#appstrate-runner)); the installer also writes `MODULES` and `FIRECRACKER_RUNNER_*`. An `http://` runner URL on a non-loopback host is accepted with a warning, as plain text: use it on a private link only.

Tier 0 writes `SANDBOX_ADAPTER` only for an explicit `docker`, and refuses `firecracker`. With no flag it has no sandbox, and runs only agents with no local source.

**Who can sign up.** A fresh unattended Docker install is closed: it prints a single-use bootstrap token, and you claim the instance at `<url>/claim`. An interactive Docker install asks for an owner email, and stays open if you leave it empty. Tier 0 stays open. `APPSTRATE_BOOTSTRAP_OWNER_EMAIL` names the owner on any tier, and `APPSTRATE_BOOTSTRAP_ORG_NAME` the first organization.

---

### Lifecycle commands

These wrap Docker Compose for a Docker install (Tiers 1 to 3). They read the Compose project name from `<dir>/.appstrate/project.json`, so you never type it.

```sh
appstrate start                       # docker compose up -d
appstrate stop                        # docker compose stop (containers and volumes kept)
appstrate restart                     # docker compose restart
appstrate logs -f                     # follow every service
appstrate logs -f postgres            # follow one service
appstrate status                      # docker compose ps
appstrate uninstall                   # docker compose down (volumes kept)
appstrate uninstall --purge --yes     # destructive: down -v, then delete <dir>
```

| Flag             | Commands    | Description                                                                                                     |
| ---------------- | ----------- | --------------------------------------------------------------------------------------------------------------- |
| `-d`, `--dir`    | all         | Install directory (default `~/appstrate`).                                                                      |
| `-f`, `--follow` | `logs`      | Stream new lines as they arrive.                                                                                |
| `--purge`        | `uninstall` | Also delete the named volumes (PostgreSQL, Redis, MinIO data) and the install directory. Asks for confirmation. |
| `-y`, `--yes`    | `uninstall` | Skip that confirmation (or `APPSTRATE_YES=1`). Required for `--purge` without a terminal.                       |

For a Compose flag the wrappers do not expose, run `docker compose --project-name <name> <verb>` yourself.

---

### `appstrate login`

Signs you in to an instance with the OAuth 2.0 device authorization grant ([RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628)).

```sh
appstrate login                                          # prompts for the instance URL
appstrate login --instance http://localhost:3000
appstrate login --profile prod --instance https://app.example.com
```

1. The CLI prints a URL and a short code, and opens the URL in your browser. On a headless host, open it yourself.
2. On the instance's `/activate` page, you sign in and approve within 10 minutes. An end-user of a space cannot approve a CLI session.
3. The CLI receives a 15-minute access token and a 30-day rotating refresh token, stores both in your OS keyring, and writes the profile to `config.toml`.
4. It pins an organization and a space.

| Flag                     | Description                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `--instance <url>`       | Instance base URL. Skips the prompt.                                                        |
| `-p`, `--profile <name>` | Profile to store the session under (default: the active one, see [Profiles](#profiles)).    |
| `--org <id-or-slug>`     | Pin this organization. Fails if none matches.                                               |
| `--create-org <name>`    | Create an organization and pin it. It comes with a default space and a `hello-world` agent. |
| `--no-org`               | Pin no organization.                                                                        |
| `--space <id>`           | Pin this space after the organization. Fails if none matches.                               |
| `--create-space <name>`  | Create a space and pin it.                                                                  |
| `--no-space`             | Pin no space.                                                                               |
| `--device-name <name>`   | Label of this device in the dashboard's session list (default: the hostname).               |

**What gets pinned.** Every later call sends the pinned ids as `X-Org-Id` and `X-Space-Id`.

| You belong to         | The CLI                                                                               |
| --------------------- | ------------------------------------------------------------------------------------- |
| One organization      | Pins it.                                                                              |
| No organization       | Offers to create one. Without a terminal, it tells you to run `appstrate org create`. |
| Several organizations | Shows a picker. Without a terminal, pass `--org`.                                     |

Then it pins the organization's only space, or its default space. After a `--no-org` or `--no-space` login, pass `-H 'X-Org-Id: …'` or `-H 'X-Space-Id: …'` on each call, or pin later with [`org switch`](#appstrate-org) and [`space switch`](#appstrate-space).

The CLI refreshes the tokens on its own. Run `appstrate login` again only if the session was revoked or the 30 days have passed.

---

### `appstrate logout`

Revokes the profile's session on the instance, then removes its stored tokens and its section of `config.toml`.

```sh
appstrate logout
appstrate logout --profile prod
```

- If the instance is unreachable, local credentials are wiped all the same, with a warning.
- A failed skill cleanup does not stop the credential removal.
- If the OS keyring refuses to delete its copy, the rest is cleaned up and the command exits non-zero, because a token still stored there is usable. With `APPSTRATE_ALLOW_PLAINTEXT_TOKENS=1` it exits 0.

**Synced skills.** Logout also removes the skills [`code sync`](#appstrate-code-sync) installed for that profile:

- The generated Claude plugin becomes the setup plugin, with no skills and no `.mcp.json`. Managed skills in shared folders are deleted.
- Logging out another profile leaves the current installation alone.
- Cleanup also runs when the credentials are already gone. A failed deletion stays recorded, so `appstrate logout --profile <name>` can retry it.
- Unmanaged files, and targets recorded under another home directory, are kept.

A Claude Code session already open keeps what it loaded. Run `claude plugin update appstrate@appstrate`, then start a new session. The next marketplace sync follows the active profile: if you removed the default profile, another configured profile may be selected and its skills installed.

**Sessions on the instance.** Revoke one session from **Account › Authorized apps**. Organization owners and admins (`access-grants:read|delete`) can revoke a member's CLI sessions with `GET /api/orgs/{orgId}/access-grants` and `DELETE /api/orgs/{orgId}/access-grants/{grantId}`, unless the member also belongs to another organization.

---

### `appstrate whoami`

Asks the instance who you are (`GET /api/profile`) and prints it with the pinned organization.

```sh
appstrate whoami
appstrate whoami --profile prod
```

```
Profile:  default
Instance: https://app.example.com
User:     alice@example.com
Name:     Alice
Org:      Acme (org_123abc)
```

It exits non-zero if the profile is missing, the session is revoked or the instance is unreachable. Scripts use it to fail early.

---

### `appstrate token`

Prints metadata about the access + refresh tokens stored for a profile. **Metadata only** — the token plaintext is never written to stdout or stderr, so copy-pasting the output into a screen share, a CI log, or a bug report never leaks a bearer.

```sh
appstrate token
appstrate token --profile prod
```

Output:

```
Profile:           default
Instance:          https://app.example.com

Access token
  Status:          fresh
  Expires:         in 14m 32s
  Expires at:      2026-04-19T16:23:45.000Z

Refresh token
  Status:          valid
  Expires:         in 29d 23h
  Expires at:      2026-05-18T16:08:45.000Z

JWT claims
  iss:             https://app.example.com/api/auth
  aud:             https://app.example.com/api/auth
  sub:             usr_abc123
  azp:             appstrate-cli
  actor_type:      user
  scope:           cli
  iat:             1713543325 (2026-04-19T16:08:45.000Z)
  exp:             1713544225 (2026-04-19T16:23:45.000Z)
  jti:             ab12cd34…
```

Status vocabulary:

- **Access**: `fresh` (> 30s remaining) · `rotating-soon` (< 30s — the next call refreshes it) · `expired` (past TTL; claims still render for diagnostics)
- **Refresh**: `valid` (> 24h remaining) · `expiring-soon` (< 24h) · `expired` (re-run `appstrate login`)

No network call — this command inspects local state only. A refresh token revoked server-side still looks `valid` here by design. Use `whoami` for a server-authoritative identity check.

If the JWT `exp` claim and the locally stored `expiresAt` diverge by more than 2 seconds, `token` flags the mismatch: the CLI decides when to refresh from the stored value, so a gap between the two can cause unexpected 401s.

---

### `appstrate org`

Changes the organization the active profile acts in, without a new login. The pinned id is sent as `X-Org-Id`.

```sh
appstrate org list            # your organizations; the pinned one is marked *
appstrate org switch          # picker
appstrate org switch acme     # by slug or id
appstrate org current         # print the pinned id
appstrate org create          # prompt for name and slug, then pin
appstrate org create "Acme" --slug acme-prod
```

| Subcommand              | Purpose                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- |
| `org list`              | List the organizations you belong to.                                                                       |
| `org switch [id\|slug]` | Pin another organization. With no argument, show a picker.                                                  |
| `org current`           | Print the pinned id. Exits 1 when none is pinned, so it works in `if` and shell prompts.                    |
| `org create [name]`     | Create an organization (with a default space and a `hello-world` agent) and pin it. `--slug` sets the slug. |

`org switch` and `org create` also re-pin the new organization's default space. Without that, the next space-scoped call would answer `404 Space '<id>' not found in this organization`.

---

### `appstrate space`

Changes the profile's default space, used by the CLI's REST commands. The pinned id is sent as `X-Space-Id`.

```sh
appstrate space list               # spaces of the pinned organization; * pinned, [default] default
appstrate space switch             # picker
appstrate space switch spc_xxx     # by id
appstrate space current            # print the pinned id
appstrate space create "Staging"   # create, then pin
```

| Subcommand            | Purpose                                                           |
| --------------------- | ----------------------------------------------------------------- |
| `space list`          | List the spaces of the pinned organization.                       |
| `space switch [id]`   | Pin another space. With no argument, show a picker.               |
| `space current`       | Print the pinned id. Exits 1 when none is pinned.                 |
| `space create [name]` | Create a space and pin it. With no argument, prompt for the name. |

Spaces are identified by id only: they have no slug.

**What needs a space.** The space-scoped routes are `agents`, `runs`, `responses`, `schedules`, `end-users`, `api-keys`, `notifications`, `packages`, `integrations`, `connection-requests`, `uploads` and `files`. `/api/webhooks` is not one of them: it takes a `spaceId` field.

- A remote run with integrations through the instance (`appstrate run --local`) needs a space.
- `packages push --create` puts a new package in the pinned space, unless `--space` names another.
- Package reads fall back to the pinned space.
- Claude Code is not affected: `code sync` never reads it, and the plugin's MCP server reaches every space you hold a role in.

---

### `appstrate api`

A curl-like, authenticated call to the instance's REST API. The CLI adds `Authorization: Bearer …`, `X-Org-Id` and `X-Space-Id` from your profile, so a script or a coding agent never handles the token.

```sh
appstrate api GET /api/agents
appstrate api /api/agents                         # method inferred
appstrate api POST /api/agents/@acme/email-sorter/run -d '@req.json'
appstrate api https://app.example.com/api/health  # absolute URL, same origin as the instance
```

The method is inferred when you give none: `HEAD` with `-I`, `PUT` with `-T`, `POST` with a body, else `GET`.

#### Headless use with an API key

In CI or a shell-only agent, pass an `apst_…` API key instead of logging in:

```sh
export APPSTRATE_API_KEY=apst_…                   # or --api-key <key>, which wins
export APPSTRATE_INSTANCE=https://app.example.com # optional when a profile exists
appstrate api GET /api/agents
```

The key replaces the profile's credential entirely, and its own organization and space apply. [Call the API with an API key](https://docs.appstrate.com/using-appstrate/headless-runs#call-the-api-with-an-api-key) gives the rules. Also:

- An empty `APPSTRATE_API_KEY` counts as unset. An empty `--api-key ""` is refused, so it never falls back to your login.
- Only `api` and `run` read the key. `openapi` and the other commands use the profile, so with `APPSTRATE_INSTANCE` set they may describe another instance than the one `api` calls.
- The process that sets the variable or the flag can read the key. Give an agent a key scoped to what it may do, not a login.

#### curl → appstrate api mapping

Replace `curl` with `appstrate api` and drop the hostname.

| curl                                | `appstrate api`                             | Notes                                                                 |
| ----------------------------------- | ------------------------------------------- | --------------------------------------------------------------------- |
| `curl https://app/api/runs`         | `appstrate api /api/runs`                   | method defaults to GET                                                |
| `curl -X POST …`                    | `appstrate api POST …` or `-X POST`         | `-X` wins over the positional method                                  |
| `curl -d @body`                     | `appstrate api POST /api/webhooks -d @body` | literal, `@file` or `@-` (stdin); also `--data-raw`, `--data-binary`  |
| `curl -F 'file=@pkg.zip'`           | `appstrate api -F 'file=@pkg.zip'`          | `;type=mime` supported                                                |
| `curl -H 'X-Foo: bar'`              | `appstrate api -H 'X-Foo: bar'`             | repeatable; wins over defaults                                        |
| (no equivalent)                     | `appstrate api -q limit=5`                  | query parameter, repeatable. Not curl's `-q`                          |
| `curl --data-urlencode 'k=v w'`     | same                                        | repeatable; the five curl forms, `@file` and `@-` included            |
| `curl -G --data-urlencode …`        | `appstrate api -G --data-urlencode …`       | `-G` moves the values into the query string                           |
| `curl -T file`                      | `appstrate api -T file /x`                  | PUT by default; `-T -` for stdin                                      |
| `curl -i`                           | `appstrate api -i`                          | status line and headers on stdout                                     |
| `curl -I`                           | `appstrate api -I`                          | HEAD only                                                             |
| `curl -L`                           | `appstrate api -L`                          | see below                                                             |
| `curl -k`                           | `appstrate api -k`                          | skip TLS verification for this request                                |
| `curl -o out`                       | `appstrate api -o out`                      | body to a file (on a `--fail-with-body` error, it goes to stdout)     |
| `curl -s` / `-sS`                   | `appstrate api -s` / `-sS`                  | silence / silence but errors                                          |
| `curl -f` / `--fail-with-body`      | same                                        | `-f` drops the body; `--fail-with-body` keeps it                      |
| `curl -v`                           | `appstrate api -v`                          | `Authorization` shows as `[REDACTED]`                                 |
| `curl -w '%{http_code}\n'`          | `appstrate api -w '%{http_code}\n'`         | see write-out variables below                                         |
| `curl --connect-timeout N`          | `appstrate api --connect-timeout N`         | exit 28 on timeout                                                    |
| `curl --max-time N`                 | `appstrate api --max-time N`                | exit 28                                                               |
| `curl --retry N`                    | `appstrate api --retry N`                   | 408, 429, 500, 502, 503, 504; exponential backoff; honors Retry-After |
| `--retry-delay`, `--retry-max-time` | same                                        | base delay (default 1 s) and total budget                             |
| `curl --retry-connrefused`          | same                                        | off by default, as in curl                                            |
| `curl --compressed`                 | `appstrate api --compressed`                | asks for gzip, deflate or br                                          |
| `curl -r 0-1023`                    | `appstrate api -r 0-1023`                   | `Range: bytes=…`                                                      |
| `curl -A 'UA'`                      | `appstrate api -A 'UA'`                     | a later `-H` wins                                                     |
| `curl -e https://ref`               | `appstrate api -e https://ref`              | sets `Referer`                                                        |
| `curl -b 'k=v'`                     | `appstrate api -b 'k=v'`                    | literal only; cookie-jar files are refused                            |

**About `-L`.** The server chooses a `Location`, and the CLI never checks it against your instance, so following it is opt-in.

- On a cross-origin hop, `Authorization` and `Cookie` are dropped. Your own `-H` headers, `X-Org-Id` and `X-Space-Id` are still sent to that host. Do not pass a second credential with `-H` and use `-L`.
- Without `-L`, a redirect is not followed: the body is usually empty, the exit code is 0, and stderr names the `Location`.

#### Write-out variables (`-w`)

Subset of curl's format string. Unknown variables pass through verbatim; `\n \r \t` escapes are expanded.

| Variable                | Meaning                                                   |
| ----------------------- | --------------------------------------------------------- |
| `%{http_code}`          | Final response status (0 on connect failure)              |
| `%{http_version}`       | Hardcoded `1.1` — fetch() doesn't expose the real version |
| `%{size_download}`      | Body bytes received                                       |
| `%{size_upload}`        | Body bytes sent (0 when unknown — FormData / stream)      |
| `%{time_total}`         | Total time in seconds, 6 decimals                         |
| `%{time_starttransfer}` | Time until first response byte                            |
| `%{url_effective}`      | Final URL after redirects                                 |
| `%{num_redirects}`      | 1 if `-L` followed a redirect, else 0                     |
| `%{header_json}`        | Response headers as JSON                                  |
| `%{exitcode}`           | Our process exit code                                     |

#### Exit codes (libcurl-aligned)

| Code | Meaning                                                  |
| ---- | -------------------------------------------------------- |
| 0    | Success                                                  |
| 1    | Generic / auth error                                     |
| 2    | Usage error (foreign host, `-G` + `-F`, cookie-jar path) |
| 6    | DNS failure (ENOTFOUND / EAI_AGAIN)                      |
| 7    | Connection refused / unreachable                         |
| 22   | Non-2xx below 500 under `-f` / `--fail-with-body`        |
| 25   | HTTP ≥ 500 under `-f / --fail-with-body`                 |
| 28   | `--max-time` or `--connect-timeout` expired              |
| 35   | TLS handshake failure                                    |
| 130  | SIGINT                                                   |

#### Differences from curl (intentional)

- **No `-u / --user`**: the whole point is that agents never see the bearer. Use `-H Authorization: …` if you really need to override (it's still `[REDACTED]` under `-v`).
- **Cross-origin `<url>` refused**: the bearer must not leave the resolved instance (the profile's, or `APPSTRATE_INSTANCE` with an API key). Explicit exit 2 with a pointer at plain `curl`.
- **Cookie jars rejected**: `-b file.txt` is refused (exit 2). An attacker-controlled path would otherwise silently end up in the Cookie header.
- **No default `Content-Type`**: `-d` / `--data-urlencode` don't auto-set `application/x-www-form-urlencoded` the way curl does. Add `-H 'Content-Type: …'` explicitly when the server expects it (avoids corrupting multipart / binary payloads elsewhere in the API).

#### Behavioral divergences worth knowing

- **`%{http_version}` always reports `1.1`**: Web fetch doesn't expose the negotiated protocol. All other `-w` variables are accurate.
- **`%{header_json}` emits lowercase header names**: WHATWG fetch normalizes response header casing; curl preserves the wire casing. Parsers that key on lowercase are unaffected; case-sensitive parsers need adjustment.
- **`--connect-timeout` is wall-clock, not per-attempt under `--retry`**: the timer starts once at the first fetch and aborts the whole run if response headers haven't arrived. curl resets it per attempt. In practice this only differs when the first attempt partially succeeds then fails mid-body (rare); retries on DNS / network errors that never touch the socket are unaffected.
- **`--retry` disabled automatically on stdin bodies**: `-d @-`, `-T -`, `--data-urlencode @-` can't be replayed after the stream is consumed. The CLI warns on stderr and falls back to a single attempt instead of silently replaying an empty body.
- **`Retry-After` delta-seconds values capped at 1 hour**: server-suggested delays above 3600 seconds are ignored and fall back to exponential backoff. A hostile / misconfigured origin can't stall a CI job overnight.

---

### `appstrate openapi`

Explores the OpenAPI 3.1 schema of the profile's instance without printing the whole document.

```sh
appstrate openapi list                              # all operations, one per line
appstrate openapi list --tag runs
appstrate openapi list --method post
appstrate openapi list --path '/api/runs/*'
appstrate openapi list --search "create run"
appstrate openapi list --json                       # machine-readable index

appstrate openapi show runAgent                     # by operationId
appstrate openapi show GET /api/runs                # by method and path
appstrate openapi show runAgent --json              # every $ref resolved

appstrate openapi export                            # raw schema on stdout
appstrate openapi export -o schema.json             # to a file (mode 0600)
```

| Flag                 | Subcommand | Description                                                |
| -------------------- | ---------- | ---------------------------------------------------------- |
| `--tag <t>`          | `list`     | Exact tag, case-insensitive.                               |
| `--method <m>`       | `list`     | HTTP method.                                               |
| `--path <glob>`      | `list`     | Path. `*` matches one segment, `**` any number.            |
| `--search <q>`       | `list`     | Substring of operationId, summary, description or path.    |
| `--json`             | `list`     | JSON array of method, path, operationId, summary and tags. |
| `--json`             | `show`     | The operation as JSON, fully dereferenced.                 |
| `-o`, `--output <f>` | `export`   | Write to a file.                                           |
| `--refresh`          | all        | Download again, and update the cache.                      |
| `--no-cache`         | all        | Neither read nor write the cache.                          |

The schema is cached per profile in `~/.cache/appstrate/openapi-<profile>.json` (or under `$XDG_CACHE_HOME`), with its ETag. A later call sends `If-None-Match` and reuses the copy on `304`.

`list` prints one line per operation, such as `POST   /api/runs/{id}/cancel — Cancel a run [Runs]`, with `[deprecated]` where it applies. Colors are off when stdout is not a terminal or `NO_COLOR` is set.

---

### `appstrate run`

Runs an agent. It can execute in two places:

| Kind             | Where it executes                                                                                          | How you get it                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| **Platform run** | On the instance, as with the dashboard's Run button.                                                       | A package id `@scope/agent[@spec]` (default), or `--remote`.      |
| **Remote run**   | On your host, inside the `appstrate` process, with your shell, filesystem and environment (the Pi runner). | A `.afps` or `.afps-bundle` path, or a package id with `--local`. |

The words can mislead: the `--remote` flag selects a platform run, while the dashboard's **Remote** badge marks a run executed on your host.

`--local` and `--remote` exclude each other, and `--remote` is refused with a path: the CLI does not upload local bundles. [Headless and CI runs](https://docs.appstrate.com/using-appstrate/headless-runs) compares the two kinds and gives CI examples.

```sh
appstrate run @scope/triage                # latest published version, on the instance
appstrate run @scope/triage@1.2.0          # exact version
appstrate run @scope/triage@beta           # dist-tag
appstrate run @scope/triage@draft          # your working copy, if you can write the package
appstrate run @scope/triage --input '{"query":"hi"}'
appstrate run @scope/triage --message "Sort these" --attach ./may.pdf --attach ./june.pdf
appstrate run ./out/triage-1.2.0.afps-bundle --integrations local --creds-file ./creds.json
```

#### What runs

An id with no `@spec` runs the **latest published version**. `draft` and `published` are reserved selectors: `@draft` runs the author's working copy (`403 draft_not_writable` for anyone who cannot write the package), and `@published` spells out the default. Neither collides with a dist-tag, since `latest` is the only one the platform writes.

**Platform run.** The CLI calls `POST /api/agents/{scope}/{name}/run`, then follows the run to its final status. It reads the transcript from `GET /api/runs/{id}/transcript` every few seconds and prints it, then the token and cost line and the result.

- A transcript entry this CLI cannot read is skipped with a warning.
- A transcript that could not be read to the end is reported on stderr and makes the exit code non-zero.
- An instance that does not serve the transcript route (`404` or `405`) is warned about once. The run is shown without its transcript, and its status alone decides the exit code.

**Remote run of a package id.** The CLI downloads the bundle (`GET /api/agents/{scope}/{name}/bundle`), checks its integrity in memory and runs it. The bytes are never written to disk, and every invocation fetches them again.

The bundle holds what a run on the instance would resolve. `@draft` takes your working copy of the agent, with skills at the published versions its ranges select and integrations at the version a run would freeze. A dependency that no published version satisfies fails the download with `422 dependency_unresolved`.

A remote run works in a temporary workspace with Pi's own tools, under their unprefixed names (`bash`, `read`, `write`, `edit`, `grep`, `find`, `ls`). They serve an integration that gives a run its workspace, such as `@appstrate/sandbox`, so an agent that requires it runs locally. In a platform run the same tools carry the integration's prefix (`appstrate_sandbox__bash`) and run in the sandbox.

#### Message and files

Some agents [take a message](https://docs.appstrate.com/features/agents#message): what you say to the agent for one run, as a text, files or both. It comes beside the parameters. The run is refused when the agent requires a message and gets none, or takes none and gets one.

- `--message <text>` is sent as you write it. A remote run registered on the instance sends it with the registration too.
- `--attach <path>` sends a file with the message. Without `--message`, the files are the message. A remote run refuses it: a file the instance stores cannot reach your host.

The CLI checks every path, uploads the files one by one, then launches the run with them, in the order given. Past the number of uploads the instance takes in a minute, it waits, then goes on. A wrong path stops the command before anything is sent, and a refused upload stops it before the launch. Repeating the command uploads the files again, so a `--run-id` already used is refused with `422 idempotency_conflict` and replays nothing.

#### Input and stored configuration

Pass parameters with `--input <json>` or `--input-file <path>`. A platform run sends them as they are, and the instance resolves and validates them.

A remote run of a package id also reads the space's run configuration (`GET /api/spaces/{id}/packages/{scope}/{name}/run-config`): model, generation settings and stored inputs. Your flags and environment variables override it. `--no-inherit` skips it, for deterministic CI. The version is never inherited.

The input of a remote run is built from three layers, each overriding the one above:

1. The `default` values in the agent's `input` schema.
2. The values stored on the space (what the dashboard's agent settings hold). Only for a package id, and not under `--no-inherit`.
3. `--input` or `--input-file`, including an explicit `null` or `""`. Only an absent key falls through.

The result is validated against the agent's `input` schema before anything executes. A missing required field or a wrong type stops the command and names the field. A required list of files needs one at least.

- A field the editor **locked** cannot be set at launch: naming it fails with `Field '<name>' is locked on this agent and cannot be set at launch`.
- A remote run registered on the instance also sends your input with the registration, which resolves it as for a platform run. Under `--no-inherit` the run page shows stored values the run did not use, and naming a locked field refuses the registration.

#### Flags

| Flag                                         | Run kind | Purpose                                                                                                                              |
| -------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `--local`, `--remote`                        |          | Force a remote run or a platform run.                                                                                                |
| `--message <text>`                           | both     | What you say to an agent that takes a message. See [Message and files](#message-and-files).                                          |
| `--attach <path>`                            | platform | A file sent with the message, or as the message (repeatable).                                                                        |
| `--input <json>`, `--input-file <path>`      | both     | Agent parameters.                                                                                                                    |
| `--connection <integration>=<connection-id>` | both     | Connection to bind to an integration (repeatable). See [Connections](#connections).                                                  |
| `--model <id>`                               | both     | A model preset id. With `--model-source env`, a provider model id (default `claude-sonnet-4-5`).                                     |
| `--api-key <key>`                            | both     | An `apst_…` key, instead of `APPSTRATE_API_KEY`.                                                                                     |
| `--run-id <id>`                              | both     | Run id. A platform run sends it as `Idempotency-Key`, so repeating the command replays the first launch.                             |
| `--json`                                     | both     | Events as JSON lines, plus the CLI's own envelopes.                                                                                  |
| `--output <path>`                            | both     | Write the final `RunResult` as JSON.                                                                                                 |
| `-v`, `--verbose`                            | both     | Also print the launch prompt, the agent's reasoning, and full tool arguments and results. Without `--json`. `APPSTRATE_VERBOSE=1`.   |
| `-q`, `--quiet`                              | both     | No tool lines. Errors and the summary still print. Excludes `--verbose`.                                                             |
| `--[no-]cancel-on-exit`                      | platform | Whether a signal cancels the run. See [Stopping](#stopping-and-exit-codes).                                                          |
| `--integrations <remote\|local\|none>`       | remote   | Where credentials come from: the instance (default), a `--creds-file`, or nowhere.                                                   |
| `--creds-file <path>`                        | remote   | JSON credentials file for `--integrations local`.                                                                                    |
| `--model-source <env\|preset>`               | remote   | Your own LLM key, or the instance's presets through the LLM proxy. Default: `preset` for a package id with `--integrations remote`.  |
| `--model-api <api>`                          | remote   | Model protocol, with `env` (default `anthropic-messages`).                                                                           |
| `--llm-api-key <key>`                        | remote   | LLM key, with `env`. Else `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `MISTRAL_API_KEY`, then `APPSTRATE_LLM_API_KEY` or `LLM_API_KEY`. |
| `--no-inherit`                               | remote   | Skip the space's stored run configuration. A platform run ignores it.                                                                |
| `--snapshot <path>`                          | remote   | JSON `{ memories?, history?, checkpoint? }` seeded into the run's context.                                                           |
| `--report <auto\|true\|false>`               | remote   | Register the run on the instance and stream its events there. `auto` (default) is on with a profile or an API key.                   |
| `--report-fallback <abort\|console>`         | remote   | What to do when the registration fails: stop (default), or go on with console output only.                                           |
| `--sink-ttl <seconds>`                       | remote   | How long the run may keep reporting. The server caps it.                                                                             |

A flag used with the wrong kind of run is refused with a message that names it, except `--no-inherit`. `--integrations remote` is accepted on a platform run.

#### Stopping and exit codes

A platform run lives on the instance and outlives the CLI. What `SIGINT`, `SIGTERM` or `SIGHUP` does depends on whether a person is there:

| Context                                                   | The signal                                                                              |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Interactive: stdin is a terminal and no `--json`          | **Cancels** the run (`POST /api/runs/{id}/cancel`). The CLI waits for the final status. |
| Otherwise: `--json`, CI, a supervisor, a background shell | **Detaches**: no cancel is sent, the CLI stops following, and the run goes on.          |

```
detached — run run_9c1e4f2a is still running on https://app.example.com
  follow it with: appstrate api GET /api/runs/run_9c1e4f2a
```

Under `--json`, the detach is one `appstrate.remote.detached` line. A detached run has no final status, so no `--output` file and no `[run complete]` / `[run failed]` line are written.

`--cancel-on-exit` and `--no-cancel-on-exit` force either behaviour. They are refused on a remote run, which dies with the CLI.

| Exit code           | When                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `0`, `1`            | Platform run: `0` on `success` with the whole transcript read, else `1`.                                                              |
| `2`                 | Platform run that ended `input_required`: the agent asks a question and waits for an answer.                                          |
| (not the status)    | Remote run: the final status does not set the exit code. Read `status` in the `--output` file. A setup or validation error exits `1`. |
| `129`, `130`, `143` | Stopped by `SIGHUP`, `SIGINT` or `SIGTERM`, whether the run was cancelled or left running.                                            |

A run that ended `input_required` neither succeeded nor failed. In place of `[run complete]`, the CLI prints the questions, their choices and the address of the run's page, where the person the run waits for answers:

```
[waiting for an answer] the agent asks a question
  1. Which mailbox should I read?
     - Work: the shared inbox
     - Personal
  Answer on the run's page: https://your-instance/o/…/runs/run_0194...
```

When the transcript could not be read, the questions are missing and the exit code is still `2`.

#### `--json` envelopes

Besides the run's events, `--json` writes four envelopes, one JSON object per line, told apart by `type`:

| `type`                       | When                                                           | Fields                                                     |
| ---------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------- |
| `appstrate.remote.triggered` | Platform run: the instance created it, before the first event  | `runId`, `instance`, `warnings` (only when there are some) |
| `appstrate.report.started`   | Remote run: the instance registered it, before it starts       | `runId`, `instance`, `warnings` (only when there are some) |
| `appstrate.remote.detached`  | Platform run: a signal detached the CLI                        | `runId`, `instance`                                        |
| `appstrate.finalize`         | Both: the run reached a final status (a detached run has none) | `result` (the run's `RunResult`)                           |

`warnings` holds the launch's items as the API returns them (`{ field, code, message, … }`), for the integrations the run starts without.

A platform run that ended on a question has `status: "input_required"` in `appstrate.finalize` and in the `--output` file. Its questions are the `arguments` of the `tool_call` part marked `question: true` that got no response, in the `appstrate.transcript.entry` events.

#### Transcript rendering

A remote run reports its transcript one settled entry at a time: a whole message, never token by token. `--json` writes each `appstrate.transcript.entry` event as it comes (`{ type, timestamp, runId, entry }`).

Without `--json`:

- The agent's text prints as `→` lines.
- Errors and warnings print as `⚠` lines on stderr.
- The `output` and published files print as `✓` lines.
- The launch prompt and the agent's reasoning print only with `-v`.

Each tool call takes one to three lines, matched to its response by the last 8 characters of the call id:

```
→ tool: bash #c1d2e3f4
  args  command: "ls -la /tmp", timeout: 5000
✓ result #c1d2e3f4 total 8 ↵ drwxr-xr-x 3 root ...
```

Arguments are cut at 200 characters and result previews at 100 (newlines shown as `↵`). `-v` prints arguments as indented JSON and the whole result, about 2 KB. A longer result is cut before transport, and a `__truncated: true` marker stays visible.

#### Connections

The instance checks connections at launch, before anything starts. It answers `409 missing_integration_connection` when an integration the run binds:

- has a broken connection (expired, under-scoped, unavailable),
- has several of your connections to choose from, or
- is marked `required` by the agent (`integrations_configuration.<id>.required`) and has nothing to bind, or is inactive in the space.

The CLI prints the refused items, one per line. A choice (`must_choose_connection`) lists its candidates: label, account, yours or shared, needs reconnection, each with the flag that names it. Run again with `--connection <integration>=<connection-id>`.

About `--connection`:

- Several values for one integration form its set in a platform run. A remote run binds one connection per integration and refuses a set (`remote_binds_one_connection`).
- It is sent as the launch's `connection_overrides`.
- Where an admin pin or an enforced organization default imposes connections, they are always bound, and `--connection` names additions only. A connection outside a set that allows no addition is refused (`override_outranked`).
- A remote run names connections through its registration. So `--connection` is refused when no run gets registered: `--report=false`, no profile or API key, `--integrations none` or `local`, or a registration that fails under `--report-fallback console`.

An integration that is not `required` never blocks for lack of a connection. The run starts without it and the CLI prints one `⚠` line per launch warning (with `--json`, the warnings are in the launch envelope):

| Warning                  | Meaning                                                                                                                       |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `not_connected`          | No connection you can reach serves the agent's selection.                                                                     |
| `must_choose_connection` | Only connections shared by other members serve it, and a shared one is never bound without a pick. The candidates are listed. |
| `auth_key_mismatch`      | Your connections use another auth than the one the agent requires.                                                            |
| `integration_unbound`    | A pin, an organization default or `connection_overrides` binds it to no connection on purpose.                                |
| `integration_not_active` | The integration is inactive in the space.                                                                                     |

In a registered remote run, the agent is told which integrations it runs without, and their tools are not exposed.

A remote run also stops, with exit code `1` and before the model is called, when an integration the agent marks `required` cannot be used on your machine: its server is unreachable, or it is one the CLI never serves (a `local` MCP server, a remote one that needs a credential). `--integrations none` runs the agent without it.

When the agent does not mark it `required`, the run goes on without it: a `warn:` line on stderr says why, and the agent is told. `--integrations none` prints no such line for the integrations it leaves out; the agent is still told.

Repair a connection from your account's connections page (`${instance}/account/connections`). Connect a new one from the integration's page in a space (`${instance}/o/<org>/s/<space>/integrations`).

#### Integration calls of a remote run

With `--integrations remote` (the default), each integration call of a remote run goes to the instance's credential proxy (`/api/credential-proxy/proxy`), which adds the connection's credential server-side. What a call can reach depends on whether the run is registered.

**Registered** (`--report`, on by default with a profile or an API key). Every call names the run (`X-Run-Id`).

- It needs the `credential-proxy:call` permission.
- It reaches the connections the run bound at registration: yours, one another member shared into the space, one an organization default imposes, the one `--connection` names.
- Registering takes `agents:run`, which does not open the proxy. A role with `agents:run` but without `credential-proxy:call` registers the run and gets `403` on each integration call.

**Not registered** (`--report=false`, or a failed registration under `--report-fallback console`). Every call is made outside a run. It needs `credential-proxy:call-own`, or `credential-proxy:call`, which implies it ([who holds which](../../docs/architecture/RBAC_PERMISSIONS_SPEC.md)).

| With                        | A call reaches                                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `credential-proxy:call-own` | **Your own** connections only. A shared one is `404 credential_not_found`; an integration under an enforced default is `403 call_permission_required`. |
| `credential-proxy:call`     | The connections usable in the space, yours and the shared ones, under its organization defaults.                                                       |

Calls outside a run name no connection. So a shared connection is used only where an organization default designates it. `409 must_choose_connection` is the answer when several connections could serve:

- several of your own for one integration, under `call-own`;
- an organization default that holds several connections;
- no connection of your own where a shared one is usable.

A refused call is not retried and nothing falls back: the agent gets the platform's problem body as the tool's error, which `-v` shows.

To list what a call outside a run would accept:

```sh
appstrate api GET /api/credential-proxy/connections | jq '.data[] | {integration_package_id, connection_id, label, owned_by_actor, call_permission_required}'
```

It returns your connections usable in the pinned space and, with `credential-proxy:call`, those shared into it. Each entry has `owned_by_actor`, the `authorized_uris` a target must match, and `call_permission_required` or `needs_reconnection` when a call would still refuse it. The route takes the same permission as a call.

A platform run involves none of this: its integrations are reached from the instance.

#### Instance restrictions

- **Protocol version.** A remote run reports in the run protocol of the CLI's release. An instance that speaks another version refuses it with `400 runner_protocol_mismatch` before creating the run: run `appstrate self-update`.
- **Closed network.** With `SANDBOX_EGRESS=closed`, the instance refuses to register a remote run of an agent that declares an integration running in a sandbox (`@appstrate/sandbox` among them), with `409 sandbox_egress_unenforceable`: it cannot close your machine's network. Use a platform run.

---

### `appstrate models list`

Lists the model presets of the instance: id, API shape and label.

```sh
appstrate models list
appstrate models list --proxy-only --json
```

- A preset is flagged `default`, `disabled` or `needs-reconnection` when that applies.
- `proxy-unsupported` marks a preset whose API shape the LLM proxy cannot route, so a remote run cannot use it. `--proxy-only` hides those.
- `--json` prints the list for scripts.

The command needs a logged-in profile.

---

### `appstrate packages` — pull, status, push, publish

Edit a package (skill, agent or integration) in a local folder with any tool, write it back to its **draft**, then publish it as a separate step. [`code sync`](#appstrate-code-sync) goes the other way: it copies skills into your coding tools and sends nothing back.

```sh
appstrate packages pull my-skill                 # the draft → <workDir>/<org>/packages/skills/@<org>/my-skill
appstrate packages status my-skill --diff        # what the folder would change in the draft
appstrate packages push my-skill                 # the folder → the draft; nobody else sees it yet
appstrate packages publish my-skill              # the draft → a version every space resolves
```

| Subcommand                 | What it does                                                                                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pull <package> [dir]`     | Downloads the draft, or a published version with `@<spec>` (`@1.2.0`, `@latest`, a range or a tag). Refuses a non-empty folder unless `--force`, which makes the folder mirror the package: other files are deleted, and listed.                       |
| `status <dir>`             | Compares the folder with the draft. `manifest.json` counts. `--diff` prints a line diff of each modified text file.                                                                                                                                    |
| `push <dir>`               | Writes every change to the draft in one atomic `PATCH /api/packages/{type}/{scope}/{name}`. Binary files travel as base64. `--dry-run` reports only. `--force` replaces the draft with the folder. `--create` with `--space <id>` creates the package. |
| `publish <package-or-dir>` | Creates a version from the draft. `--bump patch\|minor\|major` (default `patch`) when the draft is still at the latest version.                                                                                                                        |

`<package>` is `@scope/name`, or a bare name under your organization's slug. `status` and `push` also take a bare name, resolved in the work directory.

**Who may write.** A package lives in one space, its home. Only someone who may write there can read the draft (`@draft`), push or publish. Anyone else who can read the package pulls the latest published version, read-only. The CLI asks the platform for the home space (`GET /api/packages/{scope}/{name}/home`), so a package of your personal space is found while a team space is pinned.

**The folder remembers the draft it read.** `pull` records the draft's `ETag` for the folder, and `push` sends it back as `If-Match`.

- A draft edited elsewhere in between (dashboard, chat, API, another folder or machine) is refused with `412`, and nothing is written.
- A folder that never read the draft, or that pulled a published version, can only `push --force`.
- A lock table written by an older CLI (numeric locks) is refused, with the steps to rebuild it. `status` warns first.

**Publishing.** A draft still at the latest version is bumped, a draft ahead of it is published as is, and one behind it is refused. For a specific number, set it in `manifest.json` and push. Given a folder, `publish` refuses when the folder holds something the draft does not. Given an id, it publishes the draft as it is. A draft that moved in between is refused. A bump writes the new version into the `manifest.json` of each folder current with the draft. `push` never changes the version.

**An agent that requires a message.** `publish`, and `push --create`, warn on stderr that a platform that does not support Appstrate messages could run it without one.

**Creating a package publishes it.** `push` of an unknown id refuses without `--create`. With it, the CLI zips the folder, lists on stderr what it leaves out, and sends `POST /api/packages/import`. The package gets `--space`, or the pinned space, as its home, and its first version is published. A folder with only `SKILL.md` receives the manifest the platform derived.

**What the folder is**

- Entries starting with a dot (`.git`, `.env`, `.DS_Store`) and `__pycache__` are tooling state and secrets: never read, pushed, deleted from the draft or written by `pull`. So a package cannot plant a `.git/config` in your folder.
- `node_modules` is not ignored: an MCP server bundle ships `server/node_modules`.
- A file that `push` adds or modifies is at most 1 MiB. A larger unchanged file already in the draft is fine.
- A symbolic link is refused. `pull` refuses two paths that are one file on a case-insensitive disk (`A.md` and `a.md`).
- A folder without `manifest.json` is a skill: its manifest is not compared or sent.

**Try a skill before publishing it.** `claude --plugin-dir <dir>` loads the folder as `/<folder>:<name>` for that session, and `/reload-plugins` picks up edits. `push` prints the command. A published copy may also be installed: call the draft by its full name. To test whether Claude picks the skill from its description, hide the published copy first (disable the `appstrate` plugin, or move it out of `~/.claude/skills/`).

**Work directory.** `~/Appstrate Packages`, or a top-level `workDir` in `config.toml`. A working copy is `<workDir>/<org slug>/packages/<type>/@<scope>/<name>`. A folder there that holds another package is refused. So is an Appstrate instance directory (one with `.appstrate/project.json`), which `uninstall --purge` removes whole.

---

### `appstrate code sync`

Writes the skills of your spaces to this machine as [Agent Skills](https://agentskills.io/specification) directories: a Claude Code plugin, or the shared skill folders that Claude Code and Codex scan. The plugin also connects Claude Code to the organization's Appstrate MCP server.

The command runs **unattended**. A Claude Code plugin marketplace can name a local command as a plugin source: the command prints the path of a complete plugin directory. Claude Code runs it at install, then once per session in the background, and reloads the plugin when the directory's content changes. There is no daemon.

```sh
appstrate code sync --target claude-plugin                                   # the Claude Code plugin directory
appstrate code sync --target codex                                           # ~/.agents/skills/
appstrate code sync --target claude-user                                     # ~/.claude/skills/
appstrate code sync --target claude-plugin --target codex                    # both, as the marketplace command does
appstrate code sync --target claude-user --source draft                      # working copies, not published versions
appstrate code sync --target claude-plugin --space spc_prod --space spc_team # only these spaces
appstrate code sync --target codex --dry-run                                 # report the changes, write nothing
appstrate code sync --target claude-plugin --print-path                      # the plugin path as the only stdout line
```

| Flag              | Description                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--target <name>` | **Required**, repeatable, no default. `claude-plugin` is `$XDG_DATA_HOME/appstrate/claude-plugin/`, `codex` is `~/.agents/skills/`, `claude-user` is `~/.claude/skills/`. |
| `--space <id>`    | Sync only the named spaces, by ID or unambiguous exact name. Repeatable, not saved.                                                                                       |
| `--source <name>` | `published` (default) takes each skill's `latest` version. `draft` takes working copies.                                                                                  |
| `--print-path`    | Print the plugin directory as the only stdout line, every message on stderr. Needs `--target claude-plugin`, and refuses `--dry-run`.                                     |
| `--dry-run`       | Write nothing. Print one line of counts per target (`+N` new, `~N` refreshed, `=N` unchanged, `-N` removed), then one line per changed skill.                             |

With `--source draft`, the sync reads the drafts the instance lists for you (`GET /api/packages/skills/served?definition=draft`): those you may write (`skills:write` in the skill's home space), published or not. Every file is checked against the served `sha256` digest, and `SKILL.md` against the frontmatter of its entry.

#### Which skills are synced

**Your access is the selection.** By default the sync reads the skills active in every space you are a member of, where you may read skills. A skill switched off in a space is not synced from it. Joining a space adds its skills at the next sync. Leaving removes them, except those another of your spaces also supplies.

`appstrate space list` can show more spaces: an organization lists its `closed` spaces to every member, so you can ask to join. The sync skips them.

**Narrowing.** `--space` and `syncSpaces` never widen the set. `--space` applies to one run. For a lasting restriction, add IDs to the profile in `config.toml` (see [Configuration layout](#configuration-layout)):

```toml
syncSpaces = ["spc_prod", "spc_team"]
```

| Case                                                        | Result                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| `syncSpaces` removed                                        | Back to every space you are in.                                          |
| `syncSpaces = []`                                           | No business skills. The MCP connection stays.                            |
| A configured ID is gone, not joined, or supplies no skills  | Skipped with a note on stderr. The other spaces still sync.              |
| A `--space` value matches nothing, or supplies no skills    | The run fails: you just typed it.                                        |
| The organization revoked the profile's access to its spaces | Every skill installed from it is removed. With `--space`, the run fails. |
| You switch organization                                     | The list is cleared: space IDs belong to one organization.               |

**One copy per package.** A package belongs to the organization and can be listed by several of your spaces. It is downloaded once. The version is the organization's `latest`, whichever space listed it first. It can be newer than what an agent of that space runs: an agent resolves skills against the version ranges of its own manifest.

**One context per destination.** A successful sync for another profile or organization replaces what was in the requested targets. Spaces are not part of that identity, so `appstrate space switch` changes nothing. The plugin switches skills and MCP configuration together, and a network, authentication or preparation failure keeps the previous plugin. Synced folders are generated copies: local edits are not sent to Appstrate. To edit a package locally, use [`packages`](#appstrate-packages--pull-status-push-publish).

#### Set up Claude Code

```sh
appstrate login
claude plugin marketplace add appstrate/claude-plugins
claude plugin install appstrate@appstrate
```

The consent screen shows the command Claude Code will run each session:

```
if command -v appstrate >/dev/null 2>&1; then exec appstrate code sync --target claude-plugin --target codex --print-path; else exec npx -y appstrate@latest code sync --target claude-plugin --target codex --print-path; fi
```

This string must stay byte-for-byte the same. A change stops the background runs until you accept it again with `claude plugin update appstrate@appstrate`, so it ships with the CLI release that introduces it and is announced in the CHANGELOG. Skills then appear as `/appstrate:<skill>`.

**Fresh machine.** You can install the plugin first: the command falls back to `npx` without an installed CLI. With no configured profile or no pinned organization, `--print-path` still succeeds. It installs a plugin whose only skill, `/appstrate:setup`, says what is missing and which command to run. Claude can offer to run `appstrate login` itself: you only approve in the browser. The first connected sync replaces that skill.

This fallback applies to a fresh plugin only, or after `appstrate logout`. Once skills have been synced, a lapsed login fails the run, leaves the plugin as it is, and writes the session notice.

**Session notice.** Each generated plugin has one `SessionStart` hook that prints `$XDG_DATA_HOME/appstrate/skills-sync/notice.json`, if present. It never fails.

| Event                                                                                                   | The notice                                            |
| ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| A `claude-plugin` sync fails on a lost login, a missing profile or organization, or a revoked `--space` | Written, with the time and the command that fixes it. |
| A sync succeeds but finds a revoked organization                                                        | Written.                                              |
| A fresh setup plugin, or `appstrate logout`                                                             | The setup notice, with the login command.             |
| A plugin sync without any of these problems                                                             | Deleted.                                              |
| A network error, a 5xx, or a CLI that cannot start                                                      | Left alone.                                           |

The notice shows at the next session start. After the fix, run `claude plugin update appstrate@appstrate` and start a new session.

#### The MCP connection

A connected sync writes `.mcp.json` at the plugin root, from the profile's instance and pinned organization:

```json
{
  "mcpServers": {
    "appstrate": {
      "type": "http",
      "url": "https://app.example.com/api/mcp/o/org_123abc"
    }
  }
}
```

It holds no token, and the setup plugin has none. In Claude Code, open `/mcp`, select `plugin:appstrate:appstrate` and complete the browser flow if asked. This login is separate from `appstrate login`: the CLI's session is never copied into the plugin. Tools are named like `mcp__plugin_appstrate_appstrate__search`. See [plugin MCP servers](https://code.claude.com/docs/en/mcp#plugin-provided-mcp-servers).

The URL is not pinned to a space. It reaches every space you hold a role in, and each tool call that acts in a space names it (`space_id`). Claude takes it from your request, or asks which space. `--space`, `syncSpaces` and the pinned space change nothing here.

**Agents** are not synced as files. The MCP server offers each agent you can run as an MCP **prompt** named `run-<agent>`, which Claude Code lists as a slash command. The model cannot invoke a prompt on its own, so typing it is what asks for the metered run. Every MCP client with prompt support gets them: [MCP clients](../../docs/guides/connecting-mcp-clients.md#agent-prompts).

**Switching organization or instance**, or upgrading the CLI, changes the plugin. To apply it now:

```sh
appstrate org switch <id-or-slug>        # when changing organizations
claude plugin update appstrate@appstrate # re-runs the default-profile sync
```

1. For another instance, first run `appstrate login --instance <url>` on the default profile. A one-off sync with `--profile` is replaced by the default profile at the next marketplace refresh.
2. Exit the Claude Code session and start a new one. `/reload-plugins` alone can keep the previous endpoint.
3. Check the endpoint in `/mcp`, and authenticate if asked, before running an operation.

A plugin update is no proof that the OAuth flow or the switch succeeded. See [plugin caching](https://code.claude.com/docs/en/plugins-reference#plugin-caching-and-file-resolution).

**Your own MCP entries.** An `appstrate` server you configured yourself can coexist with the plugin's and expose a second set of tools. The sync never removes it: disable the one you do not want in `/mcp`. To keep the skills without the MCP connection, turn `plugin:appstrate:appstrate` off for the project ([disabling a server](https://code.claude.com/docs/en/mcp#disable-a-server-without-removing-it)). Administrators can restrict the endpoint with `allowedMcpServers` and `deniedMcpServers`, by URL or by the name `plugin:appstrate:appstrate` ([managed MCP](https://code.claude.com/docs/en/managed-mcp)).

#### Codex, or no Claude Code plugin

The marketplace command syncs `codex` too, so each Claude Code session also refreshes `~/.agents/skills/`, and Codex reads it at its next start. The target supplies skills only. It does not configure MCP.

**Connect Codex to MCP by hand.** Get the instance URL from `appstrate whoami` and the organization ID from `appstrate org current` (`appstrate org list` shows the others). Drop any trailing slash from the URL.

```sh
codex mcp get appstrate                   # inspect any existing entry first
# If no entry exists:
codex mcp add appstrate --url https://app.example.com/api/mcp/o/org_123abc
codex mcp login appstrate
```

- If `appstrate` already points where you want, keep it and log in only if needed. If it points elsewhere, use another name, such as `appstrate-acme`.
- After a change of organization or instance, edit `url` under `[mcp_servers.<name>]` in `~/.codex/config.toml`, run `codex mcp login <name>`, restart Codex and check `/mcp`. The skill sync does neither.
- Append `/s/<spc_id>` to the URL to pin the connection to one space.

See [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).

For Claude Code without the plugin:

```sh
claude mcp add --transport http --scope user appstrate https://app.example.com/api/mcp/o/org_123abc
# append "/s/<spc_id>" to pin it to one space
```

Check `claude mcp get appstrate` first, and keep that entry or pick another name. See [installation scopes](https://code.claude.com/docs/en/mcp#user-scope).

**Scheduling the sync.** Run it yourself if you do not use Claude Code, or if your organization blocks command-sourced plugins (`disableCommandPluginSources`). Schedule `appstrate code sync --target codex`, and add `--target claude-user` to feed `~/.claude/skills/`, which Claude Code reads live. With cron, give the absolute path:

```cron
*/15 * * * * $HOME/.local/bin/appstrate code sync --target codex >/dev/null 2>&1
```

On macOS, prefer a `launchd` user agent that runs the same command every 900 seconds:

- The sync reads the token from the OS keyring, which is bound to a login session. A user agent runs inside yours. A system cron job, or anything under `sudo`, may not, and then fails as "not logged in".
- `HOME` also differs per context. A scheduler that resolves another skills folder than your shell finds nothing it owns, and refuses every directory there.

The sync never writes `~/.codex/config.toml`, and directory names are stable, so a `[[skills.config]]` block that disables a synced skill keeps applying.

#### What gets written

Each skill directory holds every file of the published package except `manifest.json` and `RECORD`. One rewrite applies: the `name` in the `SKILL.md` frontmatter is set to the directory name when they differ, as the specification requires. The output holds no timestamp or sync metadata, because Claude Code versions the plugin by the hash of its content.

**Directory names.** The directory is the frontmatter `name` when it is a legal skill name, else the slug of the package name. A name stays with its package while the catalogue lists it. A newcomer claiming a taken name becomes `<scope>-<name>`, then `-2`, `-3`. Every rename is reported on stderr.

A skill published before the current frontmatter rule is synced as written and named once on stderr (`… does not pass the skill frontmatter rule …`). Claude Code and Codex may skip it: publish it again from Appstrate.

**Deleting and overwriting.** `codex` and `claude-user` are folders you also fill by hand. The sync only removes or replaces a directory that its state file records as managed for that target. Any other is left alone and reported:

```
Skipped @acme/pdf-tools on codex: /home/you/.agents/skills/pdf-tools exists and is not managed by appstrate — remove or rename it
```

Remove or rename it and run the sync again.

- Ownership is recorded per target, with the profile context (profile, instance, user, organization) and the root written to. A state file whose root or context does not match claims nothing, so every directory is treated as unmanaged.
- A state file that names no context is refused the same way. The plugin is then rebuilt whole, while skills in `codex` or `claude-user` must be removed by hand once.
- A sync that replaces directories recorded in an older ledger format backs them up first, under `skills-sync/backups/` in the data directory, and prints the path. A retry reuses an intact backup, and keeps both if the files changed.
- Files are staged under `.appstrate-staging/`, so no half-written skill is ever read.
- Syncs and logout cleanup take a `flock(2)` lock under `skills-sync/`. Where it does not work (Windows, some NFS, 9p and virtiofs mounts), the sync runs unlocked and says so.

#### Failures

The command never prompts. A whole-run failure exits 1 with a one-line remedy on stderr, which Claude Code shows under `/plugin` → Errors. Under `--print-path` on a fresh plugin, the "not configured" and "no organization" cases install the setup plugin instead.

| Condition                                                   | stderr                                                                                                                                        |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Not logged in, or profile not configured                    | `Profile "default" not configured. Run: appstrate login --profile default --instance <url>`                                                   |
| No credentials (never stored, or refresh token expired)     | `No credentials for profile "default". Run: appstrate login --profile default --instance https://app.example.com`                             |
| Session revoked (`invalid_grant`)                           | `Session for profile "default" is no longer valid (invalid_grant). Run: appstrate login --profile default --instance https://app.example.com` |
| No organization pinned                                      | `No organization pinned. Run: appstrate org switch <org-id-or-slug> --profile default`                                                        |
| `--print-path` without the plugin target                    | `--print-path prints the Claude Code plugin directory. Add: --target claude-plugin`                                                           |
| `--print-path` with `--dry-run`                             | `--print-path cannot be combined with --dry-run: a dry run writes no plugin.`                                                                 |
| The catalogue call, a target write or the state file failed | the underlying error                                                                                                                          |

**One skill failing** does not stop the others: a skill never published, bytes that do not match the served digest, or a destination the sync does not own. It is reported on stderr and skipped.

| Run                    | Exit code                                                                                                                                                                                 |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Without `--print-path` | `1`, so that a wrapper notices.                                                                                                                                                           |
| With `--print-path`    | `0` when the plugin tree was written or already current, with the path printed. Claude Code would discard the run otherwise. `1` with nothing on stdout when no plugin could be produced. |

- A skill whose download fails keeps the version on disk.
- A `429` is retried once, after the wait the instance asks for, one minute at most.
- A skill is deleted only when it left the list the instance serves. A list that fails for any selected space fails the run before anything is written.
- An entry is not written when it names a file outside its directory, two paths that are one file on a case-insensitive disk, an invalid name, size or digest, or exceeds 512 files or 16 MiB.

The sync reads `GET /api/packages/skills/served` and `POST /api/packages/skills/served/archive` (up to 50 changed skills and 16 MiB per request). They serve what an MCP client reads, byte for byte. An instance older than the CLI answers `404`: the sync then fails with that explanation, before writing anything.

---

### `appstrate self-update`

Upgrades the CLI in place. The binary knows how it was installed, and acts accordingly.

```sh
appstrate self-update                    # newest release
appstrate self-update --release v1.2.3
appstrate self-update --force            # reinstall, or downgrade
```

| Flag                  | Description                                             |
| --------------------- | ------------------------------------------------------- |
| `--release <version>` | Install this release instead of the newest.             |
| `-f`, `--force`       | Reinstall the current version, or install an older one. |

| Installed with      | What happens                                                                                   |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `curl` one-liner    | Downloads the binary, verifies its minisign signature and SHA-256, and replaces it atomically. |
| Bun (`bun`, `bunx`) | Changes nothing and prints the `bun update -g appstrate` command. Exit code 2.                 |
| Unknown             | Changes nothing and prints what to do. Exit code 2.                                            |

For the newest release, the curl channel reads the signed manifest (`https://get.appstrate.dev/channels/latest.json` and `.minisig`) and verifies it before reading it. Any failure there is fatal. `--release` skips the manifest.

Both channels and their upgrade paths: [`docs/cli/upgrades.md`](../../docs/cli/upgrades.md).

---

### `appstrate doctor`

Lists every `appstrate` on your `PATH`, with its version, channel and location. Use it when `which -a appstrate` shows several, or when `self-update` names an unexpected channel.

```sh
appstrate doctor                      # human-readable report
appstrate doctor --json               # for scripts
```

- With a local Docker install, it also reports the sandbox backend that `.env` names in `SANDBOX_ADAPTER`. None is a valid state: the instance then runs only agents with no local source, and refuses the others at launch.
- When several installations exist, any command warns once. The warning comes back when the set changes (the record is `~/.config/appstrate/dual-install-ack.json`). `APPSTRATE_NO_DUAL_INSTALL_CHECK=1` silences it.
- A hidden `__install-source` subcommand prints `{ version, source, schema: 1 }` as JSON, for installers that depend on the channel.

---

### `appstrate runner`

Installs and manages the Firecracker runner daemon (`appstrate-runner`) on a KVM host. You only need it for the opt-in Firecracker sandbox backend. The daemon holds the privileged part (KVM, TAP devices, nftables) and boots one microVM per sandbox; the platform stays an HTTP client. Architecture: [`FIRECRACKER.md`](../../docs/architecture/FIRECRACKER.md).

It runs on Linux with `/dev/kvm` and systemd, not on macOS. `install`, `update` and `uninstall` need root.

```sh
appstrate runner install --platform-url http://10.0.0.5:3000   # check the host, install, start
appstrate runner doctor [--json]                               # host checks, service state, daemon health, artifacts version
appstrate runner update                                        # fetch the daemon of this CLI's version, verify, swap, restart
appstrate runner status                                        # systemctl status appstrate-runner
appstrate runner logs -f                                       # journalctl -u appstrate-runner
appstrate runner uninstall                                     # stop and remove the daemon
```

| `install` flag         | Description                                                                                        |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| `--platform-url <url>` | IPv4 URL on which the guests reach the platform, such as `http://10.0.0.5:3000`.                   |
| `--token <token>`      | Shared bearer token (default: keep the existing one, else generate one).                           |
| `--port <port>`        | Daemon port (default `3100`).                                                                      |
| `--host <addr>`        | Bind address (default `0.0.0.0`).                                                                  |
| `--socket <path>`      | Serve on a unix socket instead of a port, for a platform on the same host. Excludes the two above. |
| `--data-dir <path>`    | State directory (default `/var/lib/appstrate-runner`).                                             |
| `-y`, `--yes`          | Skip the prompts. Requires `--platform-url`.                                                       |

| `uninstall` flag    | Description                                                   |
| ------------------- | ------------------------------------------------------------- |
| `--keep-data`       | Keep the state directory (kernel, rootfs, runs, Firecracker). |
| `--data-dir <path>` | State directory to remove (default: the installed one).       |
| `-y`, `--yes`       | Skip the confirmation (or `APPSTRATE_YES=1`).                 |

To point the platform at the daemon, set `SANDBOX_ADAPTER=firecracker`, add `firecracker` to `MODULES`, and set `FIRECRACKER_RUNNER_URL` and `FIRECRACKER_RUNNER_TOKEN`. `appstrate install --sandbox-adapter firecracker` writes these for you.

## Profiles

A profile holds one session: an instance, a user, and the pinned organization and space. Keep several to work with several instances. The first match wins:

1. `--profile <name>`
2. `APPSTRATE_PROFILE`
3. `defaultProfile` in `config.toml` (set by the first successful login)
4. `default`

```sh
appstrate login --profile prod --instance https://app.example.com
APPSTRATE_PROFILE=prod appstrate whoami
```

## Environment variables

| Variable                                                              | Effect                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `APPSTRATE_PROFILE`                                                   | Profile to use.                                                                       |
| `APPSTRATE_API_KEY`, `APPSTRATE_INSTANCE`                             | [Headless use](#headless-use-with-an-api-key) of `api` and `run`.                     |
| `APPSTRATE_ORG_ID`, `APPSTRATE_SPACE_ID`                              | With an API key, the organization and space `run` sends.                              |
| `APPSTRATE_INSECURE=1`                                                | Same as `--insecure`.                                                                 |
| `APPSTRATE_CLI_NO_OPEN=1`                                             | `login` opens no browser.                                                             |
| `APPSTRATE_ALLOW_PLAINTEXT_TOKENS=1`                                  | Accept the token file when the keyring refuses (see [Token storage](#token-storage)). |
| `APPSTRATE_YES=1`                                                     | Accept the confirmations of `install`, `uninstall` and `runner`.                      |
| `APPSTRATE_PORT`, `APPSTRATE_APP_URL`                                 | `install`: port and public URL.                                                       |
| `APPSTRATE_SANDBOX_ADAPTER`                                           | `install`: sandbox backend.                                                           |
| `APPSTRATE_BOOTSTRAP_OWNER_EMAIL`, `_ORG_NAME`                        | `install`: first owner and organization.                                              |
| `APPSTRATE_MODEL_SOURCE`, `APPSTRATE_MODEL_ID`, `APPSTRATE_MODEL_API` | Remote runs: same as the `--model*` flags.                                            |
| `APPSTRATE_LLM_API_KEY`, `LLM_API_KEY`                                | Remote runs with `env`: LLM key when the provider's own variable is unset.            |
| `APPSTRATE_VERBOSE`                                                   | `run`: `1` for verbose, `quiet` for quiet.                                            |
| `APPSTRATE_NO_DUAL_INSTALL_CHECK=1`                                   | No warning about several installations.                                               |
| `APPSTRATE_DEBUG=1`                                                   | Print stack traces on errors.                                                         |
| `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`                  | Move the directories below.                                                           |
| `NO_COLOR`                                                            | No colors.                                                                            |

## Token storage

Tokens live in the OS keyring, under `(appstrate, <profile>)`: the Keychain on macOS, libsecret on Linux, the Credential Manager on Windows.

| Situation                                                       | What the CLI does                                                                  |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| No keyring on the host (bare CI runner, container without DBus) | Warns once and stores in `credentials.json` (mode `0600`) in the config directory. |
| A keyring that refuses (locked Keychain, broken database)       | Fails, unless `APPSTRATE_ALLOW_PLAINTEXT_TOKENS=1`, which warns and uses the file. |
| Windows, Credential Manager unavailable                         | Fails. There is no file fallback: NTFS does not enforce `0600`.                    |

The file is plain text. The CLI refuses it when the file is not `0600` or the config directory is not `0700`.

## Configuration layout

```
$XDG_CONFIG_HOME/appstrate/              (or ~/.config/appstrate/)
├── config.toml                          # profiles, default profile
├── credentials.json                     # token file, only without a keyring
├── credentials.lock                     # serializes token writes across processes
└── dual-install-ack.json                # the set of installations already warned about

$XDG_DATA_HOME/appstrate/                (or ~/.local/share/appstrate/)
├── claude-plugin/                       # plugin generated by `code sync`
├── skills-sync/state.json               # which skill directory each target owns
├── skills-sync/notice.json              # what the plugin's SessionStart hook prints
├── skills-sync/sync.lock                # serializes syncs
├── skills-sync/backups/                 # directories saved before an older-ledger replacement
├── packages/<profile>-locks.json        # folder → package and the draft ETag it last saw
└── packages/<profile>-locks.lock        # serializes updates of that file
```

The `.lock` files are `flock(2)` targets and are never removed. Where `flock(2)` or the lock file is unavailable, the command runs without the lock.

**Do not delete `skills-sync/state.json` to reset the sync.** It is the only record of which folders in `~/.agents/skills/` and `~/.claude/skills/` the sync wrote. Without it, the plugin is rebuilt, but every folder in those two targets counts as unmanaged: it is reported and left alone until you remove it by hand. The file lives outside the plugin because the plugin's version is the hash of its content.

`config.toml` (mode `0600`):

```toml
defaultProfile = "prod"
workDir = "~/Appstrate Packages" # optional: root of `packages` working copies

[profile.prod]
instance = "https://app.example.com"
userId = "EWnC2cLyy88EpCGBa3WrIdS7uqI648BB"
email = "alice@example.com"
orgId = "org_123abc"
spaceId = "spc_abc123"
syncSpaces = ["spc_abc123", "spc_team456"] # optional: spaces `code sync` reads

[profile.dev]
instance = "http://localhost:3000"
userId = "SVAA9PSXrmqQmg95A3RzyydtlravhhJR"
email = "dev@example.com"
```

`orgId` and `spaceId` are sent as `X-Org-Id` and `X-Space-Id`. Without `orgId`, organization-scoped routes answer `400 X-Org-Id header is required`. Without `spaceId`, space-scoped routes answer `400 Space context required`. Pin with `org switch` and `space switch`, or pass the header with `-H`.

## Troubleshooting

**`Unauthorized — your session may have been revoked`.** The session expired or was revoked. Run `appstrate login`.

**`Space context required. Provide X-Space-Id header or use an API key.`** The profile has no space pinned: `--no-space`, an organization without a space, or a re-pin that failed during `org switch`. Run `appstrate space switch`.

**`Space '<id>' not found in this organization`.** The pinned space belongs to another organization than the pinned one, typically after a hand edit of `config.toml`. Run `appstrate space switch`.

**`This CLI is not registered on the target instance. The platform may be running an incompatible version.`** The instance has no `appstrate-cli` OAuth client. It is created at boot by the `oidc` module, so check that `MODULES` includes `oidc` and restart. If the instance is older than the CLI, install the CLI of its release: `curl -fsSL https://get.appstrate.dev | APPSTRATE_VERSION=<version> bash`.

**`Docker is required for this tier but was not found`.** Tiers 1 to 3 need Docker: Docker Desktop on macOS, Docker Engine on Linux, and on Windows inside WSL2. Tier 0 does not.

**`Bun is not installed.`** Tier 0 needs `bun` on your `PATH`. The CLI offers to install it (`curl https://bun.sh/install | bash`, no `sudo`), or get it from [bun.sh](https://bun.sh/).

**`OS keyring ... failed ... falling back to ~/.config/appstrate/credentials.json`.** The keyring is missing or refused. The file is plain text: fix the keyring to store tokens securely.

## Source + contributing

The source is in [`apps/cli/`](../../apps/cli/). Unit tests are in `apps/cli/test/`: run `bun test` from that directory.

**Smoke tests against a real instance.** The keyring is keyed by `(appstrate, <profile>)`, so isolating the XDG directories does not isolate credentials.

- Use a new `smoke-<id>` profile and pass `--profile smoke-<id>` to every command, `login` and the final `logout` included, on success or failure.
- Never use `default` or another existing profile, and never change the user's `defaultProfile`.
- Before login, read only that profile's non-secret metadata. Never read or log credentials.
- Point `XDG_CONFIG_HOME` and `XDG_DATA_HOME` at temporary directories.
- Those variables do not move `~/.agents/skills/` or `~/.claude/skills/`. Do not run real `codex` or `claude-user` writes unless their destinations are isolated: use the fake-keyring test fixtures. Do not repurpose `HOME` or `CODEX_HOME`.

### Building locally

`bun build --compile --target=bun-<host>` produces a standalone binary for the **host platform**: the native `@napi-rs/keyring` binding is taken from `node_modules` and embedded.

**Cross-compiling does not work.** `bun install` only fetches the binding of the host, so a binary built for another target compiles, prints `--help`, and crashes at the first keyring access (`login`, `logout`, `whoami`). The release pipeline (`.github/workflows/release.yml`) therefore builds each target on a native runner: macOS arm64 and x64, Linux x64 and arm64.
