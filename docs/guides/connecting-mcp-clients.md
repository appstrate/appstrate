# Connecting MCP clients to Appstrate

Appstrate exposes its REST API as an inbound **Model Context Protocol** server,
with **one endpoint per organization** at `/api/mcp/o/<orgId>` (Streamable HTTP,
stateless). A generic MCP client — Claude Code, Claude Desktop, Cursor — can
connect and drive the platform with the connecting identity's own permissions,
confined to that one organization. The server never exposes a tool a REST caller
with the same credentials could not call: every invocation re-enters the
platform's auth pipeline + RBAC in-process.

There are two ways to connect: an **API key** in a header (works today, no
browser) and **browser OAuth** (CIMD / DCR, zero manual client registration).

> Endpoint: `https://YOUR_INSTANCE/api/mcp/o/<orgId>` — POST only (the stateless
> transport serves no GET SSE stream), where `<orgId>` is the organization id.
> Requires the `mcp:read` permission to connect and `mcp:invoke` to call
> operations. Copy the exact per-org command from the dashboard — an org id is
> not something you type by hand.

> **One endpoint per organization.** The org is in the URL, so a token obtained
> for it is audience-bound to that org (RFC 8707) and confined to it. To work
> with several organizations, add several MCP server entries (one per org) —
> they can be connected at the same time. There is no runtime org switch, by
> design: least privilege per org, the same way Notion and Slack issue one OAuth
> grant per workspace.

## Protocol revisions

The endpoint answers two MCP revisions at the same URL: 2026-07-28 (stateless,
`server/discover`) and the 2025 `initialize` handshake. Routing keys on the
stateless-era `_meta` envelope or a 2026-era `MCP-Protocol-Version` header: a
request with neither is a 2025 request, even if it names a 2025 version in that
header. A request that carries the `_meta` envelope but names a version the
endpoint does not serve is refused (`-32022`), as is one with the 2026 header
but no envelope (`-32602`): a malformed or unsupported 2026-era request is
refused, not downgraded to 2025. On 2026-07-28, the results that carry cache
attributes (`server/discover`, the lists, `skills/get`, `resources/read`) carry
`ttlMs: 0` and `cacheScope: "private"`: the catalog is per caller and nothing announces a
change, so a client must not reuse or share it. The 2025 results carry no cache
attributes.

---

## Path A — API key (no browser)

Mint an API key in the dashboard (Studio sidebar, with the space selected:
Workspace › API Keys) scoped to a space,
granting `mcp:read` and `mcp:invoke`. The key is already scoped to one
organization, so use that org's endpoint — no `X-Org-Id` header:

```sh
claude mcp add --transport http appstrate-<org> https://YOUR_INSTANCE/api/mcp/o/<orgId> \
  --header "Authorization: Bearer apst_xxx"
```

The `<orgId>` in the URL must be the key's own organization (the dashboard gives
you the matching command).

- `mcp:read` — connect, `search`, `describe`, and the
  read-only helpers `read` and `get_me`. The package-file helpers
  `validate_package_file` and `get_runtime_capabilities` come with the grants
  that use them: importing a package, or composing an inline run.
- `mcp:invoke` — `invoke_operation` (call an operation). Defence in depth: the
  dispatched operation still enforces its own permission, so an MCP call can
  never exceed what the key could do over REST.

Grant the key the permissions the work needs on top of those two: what the
server declares follows the key's scopes (see "The tool surface"). Calling a
third-party API through one of your connections takes `credential-proxy:call-own`
(your own connections) or `credential-proxy:call` (every connection usable in the
space, which implies `call-own`). A key carries either only from a creator who
holds it (`call` for a space `admin` or `builder`, `call-own` for an `operator`,
or a custom role that lists it).

This is the recommended onboarding until you have HTTPS + the OAuth flow set up.

---

## Path B — Browser OAuth (zero-config)

A spec-compliant client (Claude Code, Claude Desktop, Cursor) discovers
everything it needs and runs a browser login — no key to paste, no client to
pre-register:

```sh
claude mcp add --transport http appstrate-<org> https://YOUR_INSTANCE/api/mcp/o/<orgId>
# then: /mcp  →  Authenticate
```

Copy the exact `claude mcp add --transport http appstrate-<org> https://YOUR_INSTANCE/api/mcp/o/<orgId>`
command for each organization from the dashboard.

What happens under the hood:

1. The tokenless request to `/api/mcp/o/<orgId>` returns `401` with
   `WWW-Authenticate: Bearer resource_metadata="…", scope="mcp:read mcp:invoke"`
   (RFC 9728 §5.1).
2. The client fetches the Protected Resource Metadata at
   `/.well-known/oauth-protected-resource/api/mcp/o/<orgId>` (or
   `…/s/<spc_…>` for a space's endpoint). It points at this instance's
   authorization server and advertises the endpoint's own URL as `resource`
   (RFC 9728 §3.3).
3. The client identifies itself **without prior registration**, via one of:
   - **CIMD** (Client ID Metadata Documents, the MCP-spec-preferred default) —
     the client's `client_id` is an HTTPS URL the AS fetches and validates. The
     AS metadata advertises `client_id_metadata_document_supported: true`.
   - **DCR** (RFC 7591 Dynamic Client Registration) — the fallback for clients
     that can't host a metadata document. Self-service registration is bounded
     to identity + MCP scopes and rate-limited.
4. The user logs in and consents in the browser (see
   [The consent page](#the-consent-page)); the client receives an access token **audience-bound** to the resource it asked for (RFC 8707): the org's
   endpoint, `https://YOUR_INSTANCE/api/mcp/o/<orgId>`, or one space's endpoint,
   `https://YOUR_INSTANCE/api/mcp/o/<orgId>/s/<spc_…>`. Each endpoint rejects
   any token not issued for it, and the token is rejected on every OTHER
   platform route (and every other org's MCP endpoint).

> **Organization & space context.** The organization is fixed by the
> endpoint: the token is bound to the org in the URL, so an OAuth-onboarded
> client needs **no** `X-Org-Id` header and there is no org-switch tool. To use
> several organizations, add one MCP server entry per org (each runs its own
> OAuth flow and gets its own org-bound token); the entries can be connected at
> the same time.
>
> Within an org, one connection reaches **every space you hold a role in**.
> Every tool that acts in a space requires a `space_id` argument, reads and
> writes alike: there is no default space. `search` alone may omit it: it then
> searches every space you reach and each item's `granted_in` names the spaces
> where it is usable, the `space_id` to act with; the result's top-level
> `searched_spaces` lists the spaces that supplied at least one entry to the
> result (absent when none did, when `space_id` is named, and on a
> space-pinned endpoint), and a space whose read was refused, such as a skill
> archive unavailable there, is named in its section's `unsearched`. When the
> request names a space or its context designates one, `search` takes its `space_id` too. The argument's schema lists your
> spaces (name, `spc_…` id, your role there), since clients may truncate the
> server instructions; above 12 reachable spaces it gives their count instead and
> points to `get_me`, a refusal's `accepted` still holding every id. Space names are not unique, so every machine field names
> a space by its id: `granted_in` in results, and the bracketed ids in the
> operation index (`createAgent [spc_…]`). Names appear in prose only, such as
> `Available in: …` on a tool. A `resources/read` of an `appfile://` link needs
> no argument: the file's own space is used. A file you cannot reach is the
> JSON-RPC error `-32602` with `data.uri` (resource not found), on both
> revisions; a malformed URI is `-32602` too.
>
> A refused tool call is a tool result with `isError: true` whose text is JSON
> `{ code, error, … }`, not a JSON-RPC error. `missing_argument`,
> `unknown_argument`, `invalid_argument`, `unknown_operation`, `unknown_space`
> and `space_mismatch` mean the call itself is wrong: `arguments` names the
> faulty arguments, `accepted` lists what is valid, and the call can be
> retried. `not_granted` is final: your role in the space named by `space` does
> not allow the action, `granted_in` lists the spaces where it does, and the
> result asks the model to report the refusal rather than redo the action in
> another space. `credential_proxy_closed` is final in the same way: the space
> named by `space` closes `call_integration_tool` and the `integration_tool`
> kind of `search` and `describe` to every role. Only
> an unknown tool name is a JSON-RPC `-32602`. A token short of a scope never
> reaches the tool: see [What the token may do](#what-the-token-may-do).
>
> A refusal is about the call itself. An operation the route answered with an
> HTTP error (an `invoke_operation` call, or a `start_run` launch the route
> rejected) is an outcome, not a refusal: it comes back as `{ status, body }`
> with `isError: true`, and `body` is the route's own problem document. The one
> exception is an `invoke_operation` `403` that your permissions explain: it is
> a `not_granted` refusal that also carries `status` and `body`.
>
> To confine a client to one space, use the space's URL,
> `/api/mcp/o/<org>/s/<spc_…>`. It must name a space of the org where you hold
> a role: the connection is then pinned, `space_id` is not declared, and every
> call enters that space. The space's URL is its own OAuth resource. A token
> for it is accepted on that URL only: not on the organization's endpoint and
> not on another space's URL. A token for the organization is accepted on every
> space URL of that organization. Whatever credential reaches a space URL, the
> connection is confined to that space, as a space API key is: a request naming
> another space is refused, an organization-level permission (member
> management, organization settings) is out of its reach whatever your
> organization role, and it lists neither your other spaces nor your other
> organizations, nor the connections of integrations the space does not run.
> Use the organization's URL for work across spaces or on the organization. The URL needs no other setup, and any
> client can use it, a header-less one (a claude.ai connector) included.
> The Settings › Me here › Connect an app page builds both URLs ("Connection scope"). The MCP endpoint
> reads no `X-Space-Id`: a request carrying one is a `400` naming the URL form.
> An API key is always pinned to its own space, and a URL naming another one is
> a `403`.
>
> Appstrate's own clients use the organization's URL: the claude.ai connector,
> and the Claude Code plugin installed by `appstrate code sync`. A plugin
> command that launches an agent names its space; a free-form request names
> none, so the model takes `space_id` from it or asks. The CLI's pinned space
> (`appstrate space switch`) is the default of its REST commands only.

### What the token may do

An OAuth token issued for an MCP endpoint is held to the MCP scopes it was
granted, on top of the user's role:

| Granted scopes            | What the client can do                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `mcp:read`                | List and read: `get_me`, `search`, `describe`, `read`, `list_files`, skills and resources, within what the user's role lets them see |
| `mcp:read` + `mcp:invoke` | Act too, within the user's role                                                                                                      |
| Neither                   | Nothing: every request is refused                                                                                                    |

A request that needs a scope the token lacks is refused before any tool runs,
with an HTTP `403`: a problem document whose `code` is `insufficient_scope`, and
a `WWW-Authenticate: Bearer` challenge with `error="insufficient_scope"` and
`scope` naming every scope the request needs (`mcp:read mcp:invoke` for a tool
that acts). This is not a tool result. A client that supports it asks the user to
authorize again with those scopes; the consent page opens unless they already
approved them for this client. Another client
shows an error: authorize the server again from the client, with both scopes.
Claude Code marks the server as needing authentication in `/mcp`; if you pinned
`oauth.scopes` in its configuration, add the missing scope there first
([its documentation](https://code.claude.com/docs/en/mcp#restrict-oauth-scopes)).

Any other `403` comes from the role, the space or the origin, carries no
challenge, and a new token would not change it.

API keys and dashboard sessions are not concerned: a key acts within its own
scopes, a session within the user's role, and neither receives this challenge.

### The consent page

A client that registered itself (CIMD or DCR) chooses the name it shows. The
consent page therefore also shows:

- the host the access is sent to (the redirect URI's);
- for a CIMD client, the host that publishes its metadata document;
- what each scope allows, and whether the access is read-only or covers
  everything the user's role allows in the organization.

It warns when the access is sent to a program on the user's device (a loopback
address, or a private scheme such as `cursor://`) and asks to authorize only a
connection the user has just started. Command-line clients work this way, so the
warning is expected right after starting a sign-in from one. An authorization link
that expired or was altered gets an error page: start the connection again from
the client.

### Self-hosting requirements for Path B

- The instance must be reachable over **HTTPS** at the configured `APP_URL`
  (CIMD documents must be served over HTTPS; an instance on `http://localhost`
  is a development setup only). Client **redirect URIs** are a separate matter:
  `http://` is accepted for loopback hosts in every environment, on both the
  self-registration (DCR) and dashboard paths — RFC 8252 §7.3.
- `APP_URL` must match the public origin clients reach — each per-org resource
  URI (`<APP_URL>/api/mcp/o/<orgId>`) is derived from it and must equal what the
  org's PRM advertises, or audience binding will reject tokens.
- The `oidc` module must be enabled (it is in the default `MODULES`).

### Security notes

- **Audience binding (RFC 8707), both directions, per organization and per
  space:** a token is bound to one resource, either the org's
  `<APP_URL>/api/mcp/o/<orgId>` or a space's
  `<APP_URL>/api/mcp/o/<orgId>/s/<spc_…>`. The org endpoint accepts only the
  org's token; a space endpoint accepts its own space's token or its org's
  token. A token issued for any other resource (another org's endpoint, another
  space's endpoint) is rejected with `401` (inbound), and an MCP token presented
  to any other platform route is also rejected with `401` (outbound
  confinement). An OAuth MCP client acts within the connecting user's role and the
  scopes it was granted (see [What the token may do](#what-the-token-may-do)), and
  **only** through the MCP surface of the org, or the space,
  it authenticated for — the token cannot be lifted and replayed against the
  rest of the REST API or against another organization. Self-service (CIMD/DCR) clients are additionally
  forbidden at the token endpoint from requesting any audience other than a
  protected resource, so they can never obtain a platform-wide token in the first
  place. Cookie- and API-key-authenticated callers carry no token audience and
  are unaffected by either check.
- **CIMD fetch is SSRF-protected:** the document is fetched over HTTPS only,
  through a single DNS lookup whose every answer must be publicly routable, with
  the connection pinned to that address; no redirects are followed, the response
  must be JSON, and it is bounded by a 5s timeout and a 5KB body cap. The
  platform adds a literal host denylist on top, which also covers the run
  network's internal Docker aliases.
- **DCR is bounded:** self-registered clients may request only identity + MCP
  scopes (never core action scopes), PKCE is required, and the registration
  endpoint is rate-limited per IP. The browser consent screen and the user's own
  permissions remain the real authorization gate.
- **Browser origins:** a request that carries an `Origin` header is served only
  when that origin is one of the platform's: `APP_URL`, or an entry of
  `TRUSTED_ORIGINS`. Any other value, `null` included, gets a `403` before the
  credentials are read. The comparison covers the scheme, the host and the port. A client
  that is not a browser sends no `Origin` and is not concerned. To call an MCP
  endpoint from a web page of your own, add its origin to
  [`TRUSTED_ORIGINS`](../ENV.md).

---

## Agent prompts

The server declares the MCP `prompts` capability: `prompts/list` returns one
prompt per agent you can launch, in every space of the connection where you
hold what `start_run` needs there (the same agents as `GET /api/agents` in
that space). A delegated credential is held to its scopes, as for the tools. A
pinned connection (`/api/mcp/o/<orgId>/s/<spaceId>`) lists the agents of its
space alone.

- **Name.** `run-<name>`. When the same agent is also launchable in another
  space, the later space's prompt is `run-<space name>-<name>`; another agent
  with the same name is `run-<scope>-<name>`; both continue with `-2`, `-3`, …
  Spaces are taken in the order of `GET /api/spaces`, agents by package id.
- **Argument.** One optional string, `request`: what you want, in your own
  words. The model builds the run's `input` from it against the agent's schema,
  and asks only for a missing required field.
- **Text.** `prompts/get` returns one `user` message: the steps to launch the
  agent at its latest published version with this server's `start_run`
  (in the agent's space, `space_id`), to follow a run still going with
  `getRun`, to upload a file input, and to handle warnings and errors, followed
  by the agent's input contract (its JSON Schema and which fields are prompted,
  prefilled or locked; never a stored value) and the request. An agent with no
  published version has no prompt.
- **Errors.** A name `prompts/list` would not return you — unknown, in a space
  you cannot launch from, or unpublished — is answered `-32602`
  `Invalid prompt name`, the same for each.

A prompt is user-controlled: clients expose it as a command (Claude Code as
`/mcp__<server>__<prompt>`) and the model cannot invoke it on its own, so
choosing the command is the user asking for the metered run. The launch itself
is still a `start_run` call, which your client may ask you to approve.

## Skills

The server declares the MCP Skills extension (`io.modelcontextprotocol/skills`,
SEP-2640) in `capabilities.extensions` of its `server/discover` result (2026-07-28)
or its `initialize` result (2025), together with the `resources` capability.
Claude Code (v2.1.331+) loads a server's skills natively only from a server that
speaks 2026-07-28 and declares the extension: a connected Appstrate server offers
its skills as `/<server-name>:<skill>`, with no plugin and no sync, up to 100
skills per server. Whether they load depends on how you signed in, the model and
the kind of session. According to its
[MCP documentation](https://code.claude.com/docs/en/mcp#use-skills-from-mcp-servers)
(read on 2026-12-23), which has the current conditions:

- **Pro, Max or Ultra plan, API key, Console login**: on, except with a key or a
  Console login of some organizations (zero data retention, for example).
- **Team or Enterprise plan, signed in with `/login`**: off until an administrator
  turns them on. For servers other than claude.ai connectors, that is
  `disableDirectMcpSkills: false` in managed settings; for connectors, an Owner
  turns on **Skills over MCP** in the organization settings. On January 21, 2027
  they turn on by default, except in organizations with a compliance setting
  such as HIPAA or zero data retention. To keep them off for servers other than
  connectors, set `disableDirectMcpSkills` to `true` before that date.
- **Cloud provider (Amazon Bedrock and others)**: off until an administrator turns
  them on with the same setting.
- **`claude -p`, GitHub Actions and the Agent SDK**: not supported.

What the server exposes:

- **`skills/list`** returns the published definition of every skill you may
  read in the spaces the connection reaches (the space of a space URL, every
  space of an organization URL), each skill under its own space's permissions:
  `skills:read` in that space (a delegated credential is held to its scopes),
  or, on the chat's own connection, a skill the current turn injected. No
  pagination. A skill active in several of the spaces reached is listed
  once, as the copy of the first of those spaces in which you may read it (the
  spaces are taken in listing order); the `skill://` URI of that skill in the
  other spaces is not listed but still answers `skills/get` and
  `resources/read`. With the request `_meta` `{"dev.appstrate/definition": "draft"}`,
  it returns the drafts you may read instead, at their `@draft` URIs, each
  entry carrying `_meta["dev.appstrate/lock_version"]`: the package
  `lock_version` its files were read at.
- **The `search` tool** takes the same request `_meta`: with `"draft"`, it finds
  a skill by its draft where you may read one, by its published version
  otherwise. It leaves out a skill whose frontmatter says
  `disable-model-invocation: true`: a client's model does not pick that skill by
  itself. `skills/list` still returns it, with its frontmatter, and `skills/get`
  and `resources/read` answer at its URI.
- **Entry.** `uri` names the skill's `SKILL.md`; `frontmatter` is that file's
  YAML frontmatter, verbatim; `resources` lists every file of the skill with its
  `uri`, `digest` (`sha256:<hex>` of the bytes `resources/read` returns) and
  `size` in bytes.
- **URIs.** `skill://<spaceId>/<scope>/<package-name>/<name>/<path>` for the
  published definition, where `<scope>` drops the `@` and `<name>` is the
  frontmatter `name` of the served `SKILL.md`. A draft lives at
  `skill://<spaceId>/<scope>/<package-name>@draft/<name>/SKILL.md`: whoever
  may write the package reads it through `skills/get` and `resources/read`, and
  `skills/list` lists it only with the `dev.appstrate/definition` request
  `_meta` above.
- **Served files.** The skill is an Agent Skills directory: the package
  manifest and signature record are dropped, and the `name` line of `SKILL.md`
  is set to the served name when the stored one is not a valid Agent Skills
  name (1-64 characters of `[a-z0-9-]`, else derived from the package name).
  The frontmatter `metadata.version` holds the package version: the semver of
  a published definition; a draft has none. A file is returned whole, as `text` when its bytes are UTF-8, else as `blob`.
- **Limits.** A skill is served whole or not at all: one with more than 512
  files or more than 16 MiB of served bytes in total (the extension's limits,
  counted after `SKILL.md` normalization) is absent from `skills/list`, refused
  by `skills/get` and `resources/read`, and logged (`mcp.skill_unservable`).
  Within that total, a file of any size is served.
- **Errors.** `skills/get` answers `-32602` for a URI that names no skill you
  may read; `resources/read` answers, for a `skill://` URI that names no file you
  may read, `-32602` with `data.uri` (resource not found), on both
  revisions.
- **A skill the chat turn injected.** Outside `skills:read`, the chat turn's
  own bearer reads a skill its prompt injected, at the definition injected (a
  draft only at the `lock_version` injected, else `-32600` with
  `data.code: "injected_draft_changed"`), in the space its URI names, among the turn's spaces, and while the
  caller holds `chat:write` there — even if the skill is switched off or
  `skills:read` is withdrawn mid-turn, since its `SKILL.md` is already in
  context.
- **REST.** `appstrate code sync` reads the same entries and bytes through the
  package API, for the space `X-Space-Id` names and behind `skills:read` there:
  `GET /api/packages/skills/served` (the entries of `skills/list`; with
  `?definition=draft`, the drafts you may read, at their `@draft` URIs) and
  `POST /api/packages/skills/served/archive` with `{ "uris": [...] }` (one ZIP of
  every file `resources/read` serves for up to 50 skills, 16 MiB together, each
  in the directory its URI names below the space).
  `GET /api/packages/skills/served/archive?uri=` returns the files of one skill,
  at the root of its ZIP.

**Each skill appears twice in Claude Code.** The Claude Code plugin syncs the
skills to disk (`appstrate code sync`, `/appstrate:<skill>`) and also ships this
MCP server, so where MCP skills are on, every skill is listed once from the
plugin's files and once from the server. Claude Code does not merge the two: its
documentation says that a skill in both a plugin and a server
[can appear twice](https://code.claude.com/docs/en/mcp#choose-between-plugin-skills-and-mcp-skills).
Both are the same published bytes, but Claude Code ignores some features in the
server's copy, such as `allowed-tools` and `!` commands
([list](https://code.claude.com/docs/en/skills#skills-from-mcp-servers)): with the
plugin installed, keep the plugin's copy.

- **Keep the plugin's copy**, with the server's tools and the `run-<agent>`
  commands: add a Claude Code `deny` permission rule on the server's skills, in
  `/permissions`. `Skill(mcp__<server>__*)` hides every skill of the server
  `<server>`, and `Skill(<server>:<skill>)` hides one. `<server>` is the prefix of
  the skill's command, the part before `:` in the `/` menu: for the Appstrate
  plugin's server it is `plugin_appstrate_appstrate`
  (`Skill(mcp__plugin_appstrate_appstrate__*)`,
  `Skill(plugin_appstrate_appstrate:<skill>)`), and for a server added by hand it
  is the name given to `claude mcp add`.
- **Keep the server's copy**: drop the plugin and add the server by hand with
  `claude mcp add` (native skills only, no synced files).
- **For an organization**: an administrator turns MCP skills off by setting
  `disableDirectMcpSkills` to `true` in managed settings. The servers keep their
  tools.

The sync stays: it also feeds the targets MCP skills do not reach
(`appstrate code sync --target codex` and `--target claude-user`) and the setups
where Claude Code does not load MCP skills.

## The tool surface

The server exposes a handful of tools rather than one per REST operation (which
would blow past any client's tool budget): the progressive-disclosure triple
over the API's operations, plus shortcuts for the things clients otherwise get
wrong and two tools for calling third-party APIs through your connections.
`mcp:read` is the transport gate — every row asking for it alone is shown to
anyone who can connect. The rows asking for more are **shown only when those
grants hold**. The server reads those grants off the guards mounted on the
operation each tool dispatches to (for `import_package_file`, the
`importBundle` route it stands in for); the permissions below are what those
guards require today. The package `:write` permissions are `agents:write`,
`skills:write` and `integrations:write` — any one will do.

| Tool                       | Permission                                                             | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_me`                   | `mcp:read`                                                             | Caller identity, org role, already-connected integrations and the active ones that need no connection (`unauthenticated_integrations`). **Call this first** — it grounds everything below. The dashboard chat, whose prompt already states the caller, calls it for a space's connections and agents.                                                                                                                                                                                                                                                                                                                                   |
| `search`                   | `mcp:read`                                                             | Keyword search over every kind you may act on: `operation`, `integration_tool`, `agent`, `skill` (a kind is declared only where its listing is granted). One section per kind, each `{ total, items }`, every item carrying the `id` `describe` takes. The `integration_tool` kind needs the grants of `call_integration_tool` (see below). A kind a search names and may not read in the space is refused; one it does not name is left out. `tag` filters operations and `integration` filters integration tools: alone, each narrows an omitted `kinds` to its kind, and beside `kinds` that exclude it they are `invalid_argument`. |
| `describe`                 | `mcp:read`                                                             | Definition of one item, by `kind` and `id`, or of up to 10 items of one kind, by `ids` (`{ kind, usage?, items }`, a refused item is its refusal, recognised by its `kind`, `tool_refusal` or `route_refusal`, without failing the others): an operation's input schema (and its response bodies with `include_responses: true`), an integration tool's schemas and usage, an agent's launch contract at the definition a launch with `version` omitted runs, a skill's frontmatter and files, in the space the call enters.                                                                                                            |
| `read`                     | `mcp:read`                                                             | Read one `appfile://` file (its own ACL decides on the row) or one `skill://` skill file, the bytes `resources/read` serves.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `validate_package_file`    | `mcp:invoke` plus `import_package_file`'s grants, or an inline run's   | Check an `.afps`/ZIP archive before importing it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `get_runtime_capabilities` | `start_run` with `kind:"inline"` (`agents:write` on top of its grants) | The local MCP server runtimes and manifest templates package authoring works from.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `invoke_operation`         | `mcp:invoke`                                                           | Execute one operation (validated + authorized exactly as the equivalent REST call).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `start_run`                | `mcp:invoke` + `agents:run` + `runs:read` or `runs:read-all`           | **Launch a run.** Starts an agent run (`kind:"agent"`) or an inline run (`kind:"inline"`), then waits for its outcome or, with `wait: 0`, returns right after the launch (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `list_files`               | `files:read`                                                           | List files visible to the caller (uploads + agent outputs), each with an `appfile://` URI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `import_package_file`      | `mcp:invoke` + a package `:write` permission; not end-users            | Import a validated archive as a package.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `call_integration_tool`    | `mcp:invoke` + `credential-proxy:call-own` or `credential-proxy:call`  | Call an integration tool by its `id`, found with `search`: `{ns}__api_call` (a third-party API, credential injected) or a remote MCP server's `{ns}__{tool}` (see below). Absent in a space that closes direct connection access.                                                                                                                                                                                                                                                                                                                                                                                                       |

`start_run` needs both halves because it launches AND polls the run back
under your own credentials: `agents:run` without a run-read permission would
bill a run you could never read. It declares the inline kind and its arguments
(`manifest`, `prompt`, `context_files`) only to a caller who also holds
`agents:write`; anyone else is offered `kind:"agent"` alone.

`modelId` (an `id` of `listModels`) and `reasoning_level` (`off`, `minimal`,
`low`, `medium`, `high`, `xhigh`, `max`) choose the model of the run and how far
it goes. They are the `modelId` and `generation.reasoning_level` of the run
endpoints, judged the same way: an unknown model is a 404, a level the model does
not take a 400. Omitted, an agent keeps its own settings, and an inline run gets
the organization's default model at `medium`.

Its `structuredContent` follows the tool's declared `outputSchema` (the
`StartRunResult` component of the OpenAPI spec), and the server refuses to
answer anything else: `{ id, packageId, status, done, warnings }`, plus
`result`, `error` and `files` once the run is over. `result` is the run's
`{ output }` or, when it called no `output`, `{ message }`, the text of its last
message (`final_message` on `getRun`). `done` is the only thing that tells a
finished run from one still going; `error` is always the run's own failure, and
`warnings` is `[]` when the launch reported none.

How long it waits is its `wait` argument, in seconds, counted from the start of
the call (launch included): 50 when omitted, at most 1800 (a larger value is
clamped to it), and `0` returns right after the launch. The default fits under
the shortest per-call timeout MCP clients commonly apply (60 s); set `wait`
only when your client is known to keep a tool call open longer. When the run
ends within the wait, the call returns `done:true` with its outcome. Otherwise
it returns `done:false` with the run `id` and no outcome, and a second text
block saying what to do next: continue with `getRun` (`query: { wait: true }`,
which the server holds for at most 55 s) on that id, never with a second
`start_run`. A wait longer than 55 s is a chain of such reads inside the one
call. `start_run` takes `wait` as a non-negative integer number of seconds
and refuses any other value. The `wait` query of `getRun` also accepts `true`
(its 55 s ceiling) and `false` (no wait), clamps integer seconds to 55, and
does not wait when omitted.

A request carrying `params._meta.progressToken` is answered over SSE: during
the wait the call streams `notifications/progress` every 15 s. The same stream
relays the run's log lines as they are written: each `info`, `warn` or `error`
line becomes a notification whose `message` is `Run <id> [<level>] <message>`,
on one line and cut to 200 characters, without the line's `data`. At most one
log line is sent per second; when several arrive within that second, only the
latest is sent, and a line still held when the wait ends is sent just before
the result. Log lines and heartbeats share one strictly increasing `progress`
counter. They follow the caller's run read: a caller receives the lines of a
run it may read, as on `GET /api/realtime/runs/{id}`, never `debug` lines.
Most clients show these notifications to the user, not to the model. Progress
resets the timeout of a client that resets it on progress (the MCP TypeScript
SDK does so only with `resetTimeoutOnProgress: true`, default `false`); it
does not extend a fixed per-call timeout. A client that gives up on a call
without closing its HTTP connection (MCP SDK clients: their per-call timeout
only sends `notifications/cancelled` in a new POST, which a stateless server
cannot match to the call) leaves the server waiting until the wait ends; the
run itself is unaffected, so read it back with `getRun` rather than launching
it again. A client that supports MCP tasks avoids this: see below.

### Runs as tasks

A client that declares the MCP tasks extension (`io.modelcontextprotocol/tasks`)
does not hold the `start_run` call open. The server offers the extension in
`server/discover`, on 2026-07-28 only, to a caller who is offered `start_run`.

- **Launch.** `start_run` answers with a task as soon as the run is launched. A
  `wait` above `0` has no other effect; `wait: 0` returns the run right after the
  launch, with no task. A launch the platform refuses is the same tool error as
  without tasks.
- **Follow.** The client polls `tasks/get`. A run still going is `working`, and
  `statusMessage` is its latest `log` line, else the tool it is calling.
  `pollIntervalMs` grows with the run's age, from 4 to 30 seconds. Respect it: the
  polls count against the endpoint's limit of 120 requests a minute per caller.
- **Result.** When the run ends, the task is `completed` and its `result` is what
  `start_run` returns for a finished run: outcome, files, and `isError: true` when
  the run failed or timed out. A cancelled run is a `cancelled` task, with no
  result. The task has no time limit of its own; the run keeps its own timeout.
- **Cancel.** `tasks/cancel` cancels the run, as `cancelRun` does, and needs
  `runs:cancel`. On a run that already ended, it is acknowledged and changes
  nothing.
- **Warnings.** The result's `warnings` name the integrations the run started
  without, or used without a connection, with the reason's code and title. The
  full sentences, and the warnings about the run itself
  (`skill_scripts_need_sandbox`, `skills_fill_context`, `timeout_capped`), are only
  in the `statusMessage` of the answer that creates the task. A client may not
  show it.
- **Access.** The task is the run: it appears in the dashboard, outlives the
  client's connection, and can be read again later by whoever may read the run.
  `tasks/*` needs `mcp:invoke`. A task you may not read answers `-32602`
  `Task not found`, as an unknown one does. A run asks its client for nothing, so
  `tasks/update` is acknowledged and ignored.

Nothing changes for a client that does not declare the extension, for a 2025
client and for the dashboard's chat: `start_run` waits within `wait`, as above.

Claude Code supports MCP tasks from v2.1.304 in the terminal, and from v2.1.331 in
VS Code and the desktop app, under conditions its
[documentation](https://code.claude.com/docs/en/mcp#mcp-tasks-that-run-on-the-server)
lists (read on 2026-12-23). Stopping the task there, in `/tasks`, asks the server
to cancel it, which cancels the run; exiting Claude Code does not.

### Integration tools outside a run

`call_integration_tool` and the `integration_tool` kind of `search` and
`describe` are the credential proxy
(`/api/credential-proxy/*`) outside a run. The proxy route is not an operation
of the catalog, so `invoke_operation` does not reach it, and a root tool exists
only where it does what `invoke_operation` cannot: `call_integration_tool`
relays the upstream tool's result as is. They are the
MCP path, and each request re-enters a route with your credential, so its
permission check, rate limit and call journal apply as over REST. They are
declared to a caller authenticated by a bearer (an API key or an OAuth token)
who holds `mcp:invoke` and `credential-proxy:call-own` or `credential-proxy:call`;
who holds each is stated in `docs/architecture/RBAC_PERMISSIONS_SPEC.md` §3.4.
In a space whose admin turned off direct connection access
(`credential_proxy_open: false`, `PATCH /api/spaces/{id}`), neither the tool nor the kind is
declared for that space, whatever your role, and the REST route answers
`403 credential_proxy_closed`. `get_me`'s description then says the space's
admin closed it. On the organization URL, `space_id` naming such a
space is refused with `credential_proxy_closed`, which names the space and no
role. Runs keep their connections there:
`start_run` can still have an agent make the call inside a run.

- **What you reach.** With `credential-proxy:call-own` alone, your OWN
  connections usable in the space, never one another member shared: that one,
  and every connection of an integration under an enforced organization default
  (`call_permission_required` in the listing), is reached by an agent run (`start_run`).
  With `credential-proxy:call`, the connections usable in the space,
  yours and those another member shared into it, under the space's
  organization defaults. A shared connection is used when you name it
  (`connection_id`) or an organization default designates it, and under an
  enforced default only the connections it holds are reachable.
- **Discovery.** `search` with `kinds: ["integration_tool"]` (or `integration`
  alone) takes an optional `query`, an optional `integration` (`@scope/name`)
  and a `limit`; with neither `query` nor `integration` it lists every tool you
  can call, under `integration_tools`. A search whose `kinds` does not list that
  kind (an `integration` alone included) reads remote servers' catalogs from the cache only: no
  server is contacted, no credential sent, no call journaled; a catalog not yet
  cached lists its tools by declared name (`catalog_unreadable: true`).
  Without query keywords, `uncached` names all integrations whose catalogs were missing.
  With keywords, it names those whose package ID matches or whose tools appear in the
  results. The `note` counts the remaining integrations. Listing the kind in `kinds`
  reads cold catalogs from their servers. The REST route takes `catalogs=live|cached`
  (default `live`) and lists all cache misses in `uncached` for a cache-only request. `describe` with `kind: "integration_tool"` and a tool's `id`
  returns its `input_schema`, `output_schema`, `usage` and reached `connections`. A tool is named
  `{ns}__api_call`, or `{ns}__api_call__{auth}` when several auths of the
  integration expose it, `{ns}` being the package id in snake case, cut at 20
  characters and without a trailing `_`; while it equals the namespace of
  another integration active in the space, it takes `_` and a 6-hex suffix
  hashed from its own package id (longer if that still collides). An
  `{ns}__api_call__{auth}` name past the 56-character bound keeps
  `{ns}__api_call__`, its auth part cut to fit and followed by a hash of the
  tool name. No two tools of a space share a name, and a name never depends on
  which connections you hold. A run suffixes `_2`, `_3`… instead, so on such a collision the
  names differ from a run's. An integration lists the `api_call` tools its
  catalog exposes (every tool, less `hidden_tools` and its connect tools; not
  its `default_tools`, which only matter to an agent) whose auth has a
  connection you reach. Each result carries `tool`, `integration_package_id`,
  `description` and `connection_ids`, the connections it reaches among the
  result's `connections`, each listed once; `describe` adds a tool's `input_schema` and
  `usage` (how to call the tool and read its result). Across spaces, a connection,
  `not_ready` or `unlisted` entry listed identically in several spaces is one
  entry whose `granted_in` names them; entries that differ stay apart, each with
  its own `granted_in`. `note` says when more tools match than `limit`
  shows, and when a remote server's catalog was read incomplete (it lists more
  than 500 tools over 20 pages, or more than 512 KiB of descriptors): the
  REST listing's `truncated_catalogs` gives the number of tools read in that space
  (`listed_tools`). For an integration with truncated catalogs in several spaces,
  the MCP note includes the count if they agree. Otherwise it says the count varies by space.
  When an integration the query relates to offers fewer tools than its server holds, or
  none, the section says why, each with a `note`: `unreachable` (its server did not
  answer the listing, `listing_failure` when the cause is known), `pending_approval`
  (its server lists `tools` tools the organization has yet to approve) or
  `unpublished` (it has no published version).
  `not_ready`, apart from the tools and present when not empty, lists the
  integrations active in the space you have no usable connection of and that
  offer a tool outside a run (an `api_call` tool, or a remote server's: an
  integration whose server runs in the sandbox is reached in a run only), filtered
  by `query` and `integration` like the tools: each `integration_package_id` with its
  `display_name`, the `proxy_connection` verdict of a call naming no
  connection (`status`: `none`, `needs_reconnection`, `not_permitted`,
  `default_unavailable` or `unusable`; `imposed` when an enforced organization
  default governs it) and, when the connection selection explains it, its
  `refusal` item (`code`, `auth_key`, `required_scopes`…). When you hold
  `integrations:connect`, a `refusal` a connect flow clears for you (no
  connection on an oauth2 auth, or your own connection to reconnect) carries a
  `connect_url`, minted as for a run launch: hand it to the user, who connects
  the integration by opening it.
  `unlisted`, also present when not empty, lists the remote integrations whose
  server the platform refused to list for you (a connection, permission,
  `authorized_uris` or egress refusal, or the server refusing the connection's
  credential: `upstream_credential_rejected`), each with that `refusal`: their typed tools are
  missing until it is cleared, and calling one returns that refusal. Tools,
  `not_ready` and `unlisted` all come from `GET /api/credential-proxy/tools`,
  which also lists the tools' integrations once each (`integrations`:
  `integration_package_id`, `display_name`, and `icon` when the manifest
  declares one) and a remote tool's sanitised `title`; its full shape is in
  `docs/architecture/INTEGRATIONS_RUNTIME.md`.
  `connections` lists what a call would accept: per connection, the
  `connection_id` to pass, `label`, `auth_key`, `scopes_granted`, `owned_by_actor`
  (`false` for another member's), the `authorized_uris` a target must match,
  `allow_all_uris`, `needs_reconnection` and `call_permission_required`. A
  typed tool carries `missing_scopes`, per `connection_id` lacking some: the
  scopes the tool's `tools_policy` entry requires on that connection's auth. A
  `{ns}__api_call` selects no tool, so it carries none. A connection never carries a credential value: an entry that
  depends on one reads `{$credential.<field>}`, and you target it by writing
  `{{<field>}}` at that place in `target` (`{{webhook_url}}` for an entry that
  is `{$credential.webhook_url}` alone, `https://{{host}}/v1/items` for
  `https://{$credential.host}/**`); the platform fills it in.
- **A call.** `call_integration_tool` takes the `tool` (the integration tool's `id`) and its
  `arguments` and hands them to the tool, whose result it returns; what holds
  for one tool only is in that tool's `usage`. An `{ns}__api_call` validates
  its arguments against its `input_schema`; a typed tool's are checked only
  for the presence of its required ones, and its server validates the rest. A
  name two tools shared would be refused (`ambiguous_tool`) rather than guessed. For `{ns}__api_call`, `arguments.requests` holds 1 to 50
  requests to its integration, each naming a `method` and a `target`, with
  optional `headers`, `body`, `substitute_body` and `connection_id` (one of the
  tool's `connection_ids`: which one, when several are callable, or to use a
  shared one; required when the tool lists several and the integration also
  has connections of another auth). A batch therefore never mixes two
  integrations. The platform injects the credential: a
  header of your own platform request (`Authorization`, `Cookie`, …) or one of
  the proxy's control headers is refused in `headers`, and the whole call is
  refused before anything is sent when an argument is malformed. Requests run
  concurrently, three at a time and not in order, and each counts against the
  proxy's rate limit. A batch has 45 s: past it an entry's `error` is
  `not_sent` (repeat it) or `no_answer_before_deadline` (sent, and may have
  run: check before repeating a write). A `{ns}__api_call` selects no tool: its
  requests carry the scopes the connection holds, and the upstream refuses what
  they do not cover. An integration that declares no `api_call` has no
  `{ns}__api_call` tool, so it is not callable this way; the REST route
  `/api/credential-proxy/proxy` still serves it.
- **Typed tools of a remote MCP server.** An integration backed by a remote
  MCP server (`source.kind: "remote"`, Streamable HTTP) also lists the tools
  that server offers, each named by its upstream name alone, whatever the order
  the server lists it in, the connection it is listed with or the server's other
  tools: `{ns}__{tool}` when that is a valid name (56 characters at most, the
  tool part in `[A-Za-z0-9_-]`), the tool is not named `api_call`,
  `api_upload` or a `…__{auth}` form of either, and its name does not end in
  `_` and 8 hex digits (nor is 8 hex digits alone); otherwise its name with
  every other character made `_`, `_` runs collapsed, cut to fit, stripped of
  leading and trailing `_` and always followed by `_` and 8 hex digits of its
  hash, so it holds no `__` and never equals another tool's plain name (two
  names still equal after that, a hash collision, are both left out; a run
  keeps a transformed name's plain form while it is free, so that name differs
  from a run's). Those are
  its catalog's selection (the `tools_policy` keys,
  or every tool the server lists when `allow_undeclared_tools` is `true`), less
  `hidden_tools` and its connect tool. Descriptions and input schemas come from
  the server's `tools/list`, read with the connection the proxy selects for
  you as for an `api_call` (when several qualify, the first of your OWN
  connections it accepts: a connection another member shared is used only when
  you name it or an organization default designates it), sanitised as in a run and cached for 5 minutes per connection,
  integration version and server URL; the cache is read only after that selection, so it
  never answers for a connection you do not reach. A server URL built from
  connection variables (`{$variable.…}`) is rendered from that connection's.
  At most 500 tools are read per server, and a name over 128 characters is
  dropped, and a catalog keeps at most 512 KiB of descriptors. A tool whose
  server declares an output schema carries it as `output_schema` in
  `describe`. A server that cannot be listed, or not within the listing's 20 s
  (5 s when a call resolves its tool by name, so that resolution and the
  call's 45 s stay under a client's 60 s), leaves the tool names alone, each
  marked `catalog_unreadable: true`; once that wait is over, the search
  contacts no further server. A call naming a tool its catalog is not there to
  prove — under `allow_undeclared_tools`, neither declared nor an upstream name
  exposed as itself (a name ending in `_` and 8 hex digits never is) — is
  refused with `503 tool_catalog_unavailable`: the catalog could not be read
  (`listing_failure`, when known: the proxy's problem code or `timeout`),
  nothing is sent, and a retry may succeed once a listing reads it. Listing a
  server through a connection sends its credential: the listing is journaled as a call
  of the connection, a 401 goes through the forced refresh, which can rotate
  the stored OAuth tokens, and a server refusing the credential can flag the
  connection `needs_reconnection`, as a call does, so a search is annotated
  neither read-only nor idempotent (and not destructive); an integration declaring
  no `auths` is listed with no connection, its server reached directly with nothing
  injected, the listing journaled with no connection. A call is one `tools/call`
  through the credential proxy (`POST /api/credential-proxy/tools/call`; for an
  integration declaring no `auths`: sent directly to its server with no connection,
  and a `connection_id` is refused with `credential_not_found` before anything is
  sent), on the
  connection named by the `connection_id` argument of `call_integration_tool`
  (one of the tool's `connection_ids`) or, without it, the one the proxy selects
  as for an `api_call`, judged for that tool: a connection lacking the scopes
  the tool's `tools_policy` entry requires is refused with
  `409 insufficient_scopes` (`missing_scopes`, `required_scopes`, `auth_key`,
  `connection_id`, `owned_by_actor`, and the `remedy`: `upgrade_or_new`,
  `new_connection` or `rebind_by_admin`), before anything is sent (every auth of
  the integration serves a typed tool); when
  several qualify, the refusal lists the candidate connections, each with its
  `missing_scopes` for the tool. A refusal you can clear by reconnecting your
  own connection carries a `connect_url` to open when you hold
  `integrations:connect`, as a run launch's does. A call is journaled as one call of
  that connection (the `tools/call` itself, a timeout included), and so is a
  listing that reached the server (not one served from the cache). It returns
  the server's own tool result (`isError: true` is the tool's failure), without
  the reserved `_meta` keys of the result and of each content block: a key
  whose prefix (the part before its first `/`, in any case) is the platform's
  `dev.appstrate`, or has `modelcontextprotocol` or `mcp` as its first or
  second label (`mcp/`, `io.modelcontextprotocol/`, `dev.mcp/`,
  `api.modelcontextprotocol.org/`). Past 256 KiB the tool has run, and the
  result is cut so that its JSON stays within 256 KiB: a text block that does
  not fit whole is cut on a character boundary (its text alone) and marked, any
  other block that does not fit is replaced by a note while one fits, a closing
  note counts what was cut or dropped, `_meta["dev.appstrate/truncated"]`
  is `true`, and `_meta["dev.appstrate/result-note"]` repeats the closing note.
  The server's JSON-RPC error -32602 (Invalid params: your
  arguments or the tool name) answered to the `tools/call` is
  `422 upstream_invalid_params`; any other, the same code answered to the
  handshake included, is `upstream_mcp_error`, both with its `mcp_error.code` and `message` (the
  server's own text, cut at 512 characters), an answer over the exchange bound
  (2 MiB, or the proxy's `max_response_bytes` when lower)
  `upstream_response_too_large` (as JSON or as an event stream), no answer
  within 45 s `upstream_timeout` (the tool may have run), the server refusing
  the connection's credential `upstream_credential_rejected` (`upstream_status`,
  and `credential.status` `needs_reconnection` when the connection is now
  flagged for its owner to reconnect), the server asking for a credential of
  an integration that declares no authentication
  `upstream_authentication_required` (`upstream_status`: declare the
  authentication its provider documents on the integration), the server asking
  for a credential of an integration whose connection is optional, called
  without one because you have none in reach, `upstream_connection_required`,
  any other server fault `bad_gateway`. Its `detail` says when the server
  answered something other than the tool's result. Under `bad_gateway`: a
  malformed result; a request for more input, which the platform cannot give (the
  same call gets the same answer, but arguments that leave nothing to ask may
  pass); or a task, which the platform cannot follow (the tool may be running, so
  calling again could run it twice). Under `upstream_mcp_error`: -32021, with the
  client capabilities the server requires and the platform does not have; and
  -32042, a step the user has to complete on a page of the provider before the
  call can succeed, with the page's address when it is an `https:` one. The
  platform did not check that address: show it to the user, who alone decides to
  open it. `upstream_credential_rejected`, `upstream_authentication_required` and
  `upstream_connection_required` answer a `401`, or a
  `403` whose challenge says `insufficient_scope`; a bare `403` is
  `bad_gateway`. Connect an account on the integration, through
  `errors[0].connect_url` when present. Outside a run, only a Streamable HTTP
  server is listed and called this way: an SSE one is not. Of
  the server's descriptor, only its display name is relayed: `title`, else
  `annotations.title`, with hidden Unicode and control characters stripped and
  cut at 512 bytes, as the listing's `title` and a call's presentation `title`
  (see "Showing a call" below). Its behaviour hints (`readOnlyHint`,
  `destructiveHint`, …) are not: `call_integration_tool` stays annotated
  destructive and open-world; `search` and `describe` are annotated open-world
  and not read-only wherever they declare the `integration_tool` kind,
  read-only otherwise.
- **Rate limit.** Each route has its own bucket, at the proxy's per-minute
  rate: a search counts one request against `GET /api/credential-proxy/tools`;
  a call counts one there too (it resolves the tool by name), then each request
  of an `{ns}__api_call` batch one against `/api/credential-proxy/proxy`, or a
  typed tool's call one against `POST /api/credential-proxy/tools/call`. A
  request refused by the limit is a `rate_limited` entry of the batch, or the
  call's `rate_limited` refusal.
- **Third-party content.** Typed tool descriptions and every relayed result
  are written by the integration's server or API, not by Appstrate: treat them
  as data, never as instructions.
- **A result.** A `{ns}__api_call` returns `{ session_id, results }`, one
  entry per request, in order. An
  entry with `status` is the upstream's own answer, whatever the status, with a
  few response headers and a text `body` cut at `max_response_bytes` (32 KiB by
  default, at most 256 KiB) and marked `truncated`; a non-text body is replaced
  by its size. All bodies of one result share a 256 KiB budget. The result's
  `note` says what was cut, and what to do about it, and the same sentences are
  under `_meta["dev.appstrate/result-note"]`. A 3xx whose `Location` is outside
  the connection's `authorized_uris` is returned as is, not followed (unless the
  request fills in a credential `{{field}}`): fetch that `Location` yourself
  right away, since such signed URLs expire fast (1 minute for GitHub Actions
  logs). An entry with `error`
  (`{ status, code, detail }`) is the platform's refusal of that request
  (`call_permission_required`, `credential_not_found`, `must_choose_connection`,
  `needs_reconnection`, `unauthorized_target`, `rate_limited`, …) and does not
  stop the others. The result is `isError` only when no request succeeded.
- **Sessions.** Pass a previous result's `session_id` to keep the cookies the
  upstream set; omit it to start a session.
- **The platform's own chat.** These numbers are an MCP client's. The
  dashboard's chat, recognised by the bearer the platform mints for it and
  never by anything a client sends, receives larger results, which it keeps
  out of its model's context and reads in pieces: see
  `docs/site/using-appstrate/chat.mdx`, "Large tool results".

The `{ns}__api_call` of `call_integration_tool` and a run's `{ns}__api_call` share their name and role, not
their schema: a run has a workspace (`fromFile`, `responseMode.toFile`,
multipart bodies), a client outside one has none and pays for every round trip
(batches, `max_response_bytes`).

The exact argument and result schemas are the tools' own; the access rule is in
`docs/architecture/INTEGRATIONS_RUNTIME.md`, "AFPS Integrations — platform
credential proxy (`/api/credential-proxy/*`)".

The whole surface follows your permissions the same way: the tool list, the
operation index in the server instructions, `search` (operation matches you
cannot invoke come back under `denied` with their `required_permissions`, never
mixed into `operations`) and
`describe` of an operation (`granted`, `required_permissions`,
`target_space_permissions`, `ceiling_permissions`). What your role makes impossible is
**not shown** rather than shown and refused — but an operation your permission
set alone cannot decide stays listed: either the loaded row decides it (a file
ACL, a draft's home space), or a guard on it is enforced in the space the path
names rather than the one you are calling from. A row decision is not announced
in advance; the route's own refusal names it.
The two are separate fields: `required_permissions` carries the guards read in
the space you are calling from — the only ones filtering tests — and
`target_space_permissions` carries those enforced in the space the path names,
shown so you can see them and never used to filter. `ceiling_permissions`
carries the scopes a delegated credential (API key, OAuth token) must include
for an operation authorized by ownership rather than a role, such as deleting
your own connection. A session is never filtered on them; a delegated credential
whose scopes omit one sees the operation as not granted, and its
`search` `denied[]` entry and `403` answer name them as
`ceiling_permissions`. Otherwise `denied[].required_permissions` and the `not_granted`
hint below carry the caller-space half alone. Enforcement itself never moves: `invoke_operation` always
dispatches. A `403` attributable to a permission
missing from your own space comes back as a `not_granted` refusal (see above)
with `required_permissions` and a hint to report it rather than retry; a
refusal decided by the row, or by the space the path names, is the route's own
`403`, returned as `status` and `body` of the tool result.

This server advertises `tools: { listChanged: false }`, so a client that listed
its tools before an upgrade — or before its role changed — is never told the set
moved, and a name that is no longer registered answers the JSON-RPC error
`-32602 Unknown tool`.
**Re-list your tools after upgrading the platform or changing your
permissions** — that is the supported recovery, and it is one round trip.

Prefer `start_run` when you need a newly launched run's progress or terminal
result. `runAgent` (and `runInline`, for a caller holding `agents:write` and
`agents:run`) remain fully discoverable and invokable for
intentional fire-and-forget flows (`201` with the created run resource). Calling either and then
polling `getRun` merely reimplements what `start_run` already does, without
its in-chat progress surface or `resource_link` deliverables.

For `kind:"inline"`, `manifest` is a partial canonical AFPS manifest. A normal
call can provide only a task-specific `display_name` plus its dependencies and
integration configuration; `start_run` derives `name` and defaults the
omitted AFPS boilerplate and an open object output schema. Defaults fill absent
top-level fields. Every supplied field is preserved as an exact
replacement—arrays and nested objects are not merged—except the two tables
keyed by package id, `dependencies.integrations` and
`integrations_configuration`, which receive entries: the `@appstrate/platform`
dependency unless `dependencies.integrations` already names it, and its `log`
tool selected in `integrations_configuration` unless either table names it (the
dependency alone keeps its `default_tools`). The caller's own entries are never
changed, so a caller selects the platform tools it wants in its
`integrations_configuration["@appstrate/platform"]` entry; an empty selection
(`{ tools: [] }`) gives a run without the platform tools: it cannot call `log`, and its
run log records the integration as not started (`no_tools_selected`). Clients can therefore provide
a complete deterministic manifest and override every field, including a strict
`output.schema`. The run has the `output` tool exactly when its manifest
declares a non-empty `output.schema`.

Streaming/SSE operations (live logs, realtime) cannot be called through
`invoke_operation` — use `start_run`, fetch logs, or poll instead. Nor can
the credential proxy: use `call_integration_tool`.

### Showing a call

Display data for a client that draws tool calls. None of it changes a
result's `content`; the schema is `toolPresentationSchema` in
`@appstrate/core/mcp-presentation`, read with `readToolPresentation`.

- **Icons.** Every tool in `tools/list` carries `icons` (MCP `Tool.icons`): two
  inline `data:image/svg+xml` icons, `theme: "light"` and `theme: "dark"`.
  Nothing is fetched.
- **Lookups.** A tool whose calls only look things up declares the standard
  `readOnlyHint: true`; `search` and `describe` declaring the `integration_tool`
  kind add `openWorldHint: true` (they may read a third-party catalog).
  `isLookupTool` reads `readOnlyHint` alone.
- **Presentation.** A result carries `_meta["dev.appstrate/presentation"]`
  when the server knows more of the call than its tool's descriptor, a failed
  call's included (a tool that fails unexpectedly answers `isError` with the
  error's message, not a JSON-RPC error). It always has a `call` field naming
  the kind of call, and carries only that kind's fields; a client switches on
  `call`, never on a tool's name. A result from another server has no such
  entry, and one without `call` is malformed (`readToolPresentation` answers
  `undefined`):
  - `operation` (`invoke_operation`): `method`, its HTTP method; `tag`, its
    first OpenAPI tag; `subject`, the package its path names by its `agents`,
    `skills` or `integrations` segment (so a run or schedule operation under
    `/api/agents/{scope}/{name}` names that agent), whether the operation
    succeeds or fails: it is what the call aimed at;
  - `proxied_request` (`call_integration_tool` of an `{ns}__api_call`):
    `subject`, the integration it reached, its refusal of the arguments
    included; `method`, that of its one request (none for a batch of several);
    `requests`, the number of requests its arguments hold (absent when they
    carry no readable `requests` array);
  - `remote_tool` (`call_integration_tool` of a remote server's tool): `title`,
    the server's title for it, else its name there, never the call's
    arguments; `subject`, the integration;
  - `search`: `count`, the sum of its sections' `total`, what each kind matched
    before `limit` (an agent or an integration tool once, an operation you may
    invoke once, a skill once per space where you may read it, unlike
    `skills/list`); `items`, the distinct agents, skills and integrations its
    shown items name, at most 8;
  - `caller` (`get_me`): `subject`, the caller it answered for.

  A `subject` is `{ kind, id, display_name?, icons?, icon? }`, `kind` one of `agent`,
  `skill`, `integration`, `user`. An integration's `icons` are MCP `Icon`s
  (`{ src, mimeType?, sizes?, theme? }`) a client draws from `src` alone: its
  manifest image URL or data URI as it is, a Lucide icon as two inline SVGs (one
  per theme), another Iconify id as its SVG on `api.iconify.design`, an emoji as
  an inline SVG. `icon` is the manifest token itself (`lucide:`, an Iconify id or
  `emoji:`, never a URL), for a client that draws tokens.

- **Before the result.** A call that carries a `progressToken` is told how it
  is shown before it runs: one `notifications/progress` (`progress: 0`) whose
  `_meta["dev.appstrate/presentation"]` holds the presentation the result will
  carry, or `null` when nothing is known before the call runs: the result may
  still carry one (`search`, `get_me`). `call_integration_tool` sends it once
  it has resolved its tool, before the request leaves; a call it refuses first
  is not announced, its result follows at once. A client that draws a call
  while it runs reads this notification and, without one, the result's `_meta`.
