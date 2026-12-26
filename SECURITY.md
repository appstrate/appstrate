# Security Policy

## Reporting Security Vulnerabilities

**Do NOT open public issues for security vulnerabilities.**

If you discover a security vulnerability in Appstrate, please report it responsibly through one of these channels:

1. **GitHub Security Advisories** (preferred): Use [GitHub's private vulnerability reporting](https://github.com/appstrate/appstrate/security/advisories/new) to submit a detailed report directly on the repository.
2. **Email**: Send a report to **security@appstrate.dev** with a description of the vulnerability, steps to reproduce, and any relevant proof-of-concept code.

Please include as much detail as possible:

- Affected component (API, sidecar, runtime, frontend, core library)
- Steps to reproduce the vulnerability
- Potential impact and attack scenario
- Suggested fix, if any

## Supported Versions

| Version                                    | Support Level         |
| ------------------------------------------ | --------------------- |
| Latest release                             | Full support          |
| Previous major                             | Security patches only |
| Pre-1.0: the last 12 releases, or 6 months | Security patches only |
| Older versions                             | Not supported         |

We recommend always running the latest release. Security patches for the previous major version are provided on a best-effort basis and only for critical or high severity issues.

**The pre-1.0 row is the one in force.** Until a `2.0.0` exists, "previous major" names nothing. So the supported window is the last 12 releases or 6 months, whichever reaches further back.

An upgrade from outside that window is not supported: re-install rather than upgrade in place. Inside it, an upgrade starts from `1.0.0-beta.75` or later with that release's data scripts run (the upgrade floor). An older instance stops at `1.0.0-beta.74`, then at `1.0.0-beta.75`, before going further. See the [upgrade guide](docs/site/self-hosting/upgrading.mdx).

## Response Timeline

| Stage                       | Timeline               |
| --------------------------- | ---------------------- |
| Acknowledgment              | Within 48 hours        |
| Initial assessment          | Within 5 business days |
| Fix — Critical (CVSS 9.0+)  | 7 days                 |
| Fix — High (CVSS 7.0–8.9)   | 14 days                |
| Fix — Medium (CVSS 4.0–6.9) | 30 days                |
| Fix — Low (CVSS 0.1–3.9)    | 90 days                |

Timelines start from the initial assessment. We will keep you informed of progress throughout the process.

## Disclosure Policy

Appstrate follows a coordinated disclosure process:

1. **Confirm** — We acknowledge the report and begin investigation.
2. **Fix** — We develop and test a patch in a private branch.
3. **Advisory** — We prepare a GitHub Security Advisory with CVE assignment (when applicable).
4. **Release** — We publish the patched version and the advisory simultaneously.
5. **Credit** — We credit the reporter in the advisory (unless anonymity is requested).

We ask reporters to allow us reasonable time to address the vulnerability before any public disclosure. We aim to coordinate a disclosure timeline that works for both parties.

## Safe Harbor

Security research conducted in accordance with this policy is considered authorized. We will not pursue legal action against researchers who:

- Act in good faith to avoid privacy violations, data destruction, and service disruption
- Only interact with accounts they own or have explicit permission to test
- Report vulnerabilities promptly and do not exploit them beyond what is necessary to demonstrate the issue
- Do not exfiltrate, retain, or disclose user data discovered during research
- Follow the reporting process described above

If in doubt about whether your research complies with this policy, contact us at **security@appstrate.dev** before proceeding.

---

# Appstrate Security Architecture

Appstrate runs AI agents that can be given a terminal: the commands a model writes run inside an ephemeral sandbox, with full access to bash, curl, and arbitrary tools. Users connect sensitive services — Gmail, ClickUp, Brevo, Google Calendar — via OAuth or API keys. The central security challenge is: **how do you give an AI agent the ability to call authenticated APIs without ever exposing credentials to the agent itself?**

This document describes Appstrate's defense-in-depth approach, the threat model it addresses, and how each layer maps to industry standards.

---

## Table of Contents

- [Reporting Security Vulnerabilities](#reporting-security-vulnerabilities)
- [Supported Versions](#supported-versions)
- [Response Timeline](#response-timeline)
- [Disclosure Policy](#disclosure-policy)
- [Safe Harbor](#safe-harbor)
- [Threat Model](#threat-model)
- [Architecture Overview](#architecture-overview)
- [Layer 1 — Network Isolation](#layer-1--network-isolation)
- [Layer 2 — Credential Brokering](#layer-2--credential-brokering)
- [Layer 3 — URL Authorization](#layer-3--url-authorization)
- [Layer 4 — Container Hardening](#layer-4--container-hardening)
- [Layer 5 — Platform Authentication](#layer-5--platform-authentication)
- [Layer 6 — Data Isolation (Two-Tier Scoping)](#layer-6--data-isolation-two-tier-scoping)
- [Layer 7 — Input Validation](#layer-7--input-validation)
- [Layer 8 — Operational Safety](#layer-8--operational-safety)
- [Industry Standards Compliance](#industry-standards-compliance)
- [Academic Research Alignment](#academic-research-alignment)
- [References](#references)

---

## Threat Model

Appstrate assumes the AI agent is **untrusted**. This is not a theoretical concern — it is the defining constraint of the system. The agent executes arbitrary code from an LLM, which can be influenced by:

| Threat                              | Vector                                                                        | Impact                                           |
| ----------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------ |
| **Prompt injection**                | Malicious content in emails, tickets, or API responses processed by the agent | Agent executes attacker-controlled instructions  |
| **Credential exfiltration**         | Agent reads environment variables or files containing OAuth tokens            | Full account takeover of connected services      |
| **Lateral movement**                | Agent reaches the platform API or other containers on the network             | Access to other users' data, platform compromise |
| **Unauthorized API calls**          | Agent calls APIs beyond its declared scope                                    | Data destruction, spam, financial loss           |
| **Data leakage via error messages** | Credentials appear in error responses, logs, or stack traces                  | Token exposure through side channels             |

The OWASP Top 10 for LLM Applications (2025) classifies these under **LLM01 (Prompt Injection)**, **LLM02 (Sensitive Information Disclosure)**, and **LLM06 (Excessive Agency)**.

**Design principle:** Every defense assumes the agent is actively hostile. No single layer is sufficient — each layer independently limits blast radius.

---

## Architecture Overview

A run's agent loop runs inside the platform API process (`apps/api/src/services/run-launcher/in-process.ts`): it calls the model, and serves the tools that need no sandbox (`{ns}__api_call`, a remote MCP server's tools, the `@appstrate/platform` tools) itself (`apps/api/src/services/run-loop/tool-sources/`). A run gets an isolated, ephemeral sandbox only when its agent declares a local integration; `@appstrate/sandbox`, which gives the model a terminal and files, is one. A child run works by default in its parent's sandbox ([below](#what-a-run-shares-with-its-child-runs)). Under Docker, the sandbox is a dedicated network, a sidecar and one runner container per local integration:

```
    Platform API process
    ┌──────────────────────────────────────────────┐
    │ Run loop: model calls, api_call, remote MCP, │
    │ @appstrate/platform tools                    │
    │ credentials injected here, never handed to   │
    │ the model                                    │
    └──────────────────────┬───────────────────────┘
                           │ x-appstrate-sidecar-auth
                           │ (per sandbox)
    ╔══════════════════════╧══════════════════════╗
    ║  Docker Network: appstrate-exec-{runId}      ║
    ║  (internal bridge, per-run, ephemeral)       ║
    ║                                             ║
    ║  ┌───────────────────────┐                  ║
    ║  │   Sidecar Container   │                  ║
    ║  │   alias: "sidecar"    │                  ║
    ║  │                       │                  ║
    ║  │ - RUN_TOKEN        ✓  │ ← egress network ║
    ║  │ - PLATFORM_API_URL ✓  │                  ║
    ║  │ - Spawns the runners  │                  ║
    ║  │ - Fetches a local     │                  ║
    ║  │   runner's credential │                  ║
    ║  │ - Egress listeners    │                  ║
    ║  └──────────▲────────────┘                  ║
    ║             │                               ║
    ║  ┌──────────┴────────────┐                  ║
    ║  │   Runner Containers   │                  ║
    ║  │   (one per local      │                  ║
    ║  │    integration)       │                  ║
    ║  │                       │                  ║
    ║  │ - NO RUN_TOKEN        │ ← no route out   ║
    ║  │ - NO sidecar token    │   but the        ║
    ║  │ - bash, files: the    │   sidecar's      ║
    ║  │   @appstrate/sandbox  │   listeners      ║
    ║  │   runner, which holds │                  ║
    ║  │   no credential       │                  ║
    ║  └───────────────────────┘                  ║
    ╚═════════════════════════════════════════════╝
```

**What the model's commands can reach:** the runner's own listeners at the sidecar. Every route out of a runner crosses one: a runner whose integration has a connection reaches what that connection's rendered `authorized_uris` allow, and a `network: "proxy"` runner (system packages only; `@appstrate/sandbox` declares it) reaches public destinations through a forward proxy of its own, which refuses every internal address, the platform API included.

Under `SANDBOX_EGRESS=closed` that runner gets no forward proxy: only the egress listener with an empty allowlist, which refuses every destination, so the model's commands reach no Internet and only its integrations reach the outside.

One residual holds in both modes: runners of one run share its network and can reach each other directly, so a runner can relay through a sibling with a wider allowlist (`docs/architecture/SIDECAR.md` → "Residuals").

The sidecar's control port answers only the per-sandbox `x-appstrate-sidecar-auth` token, which the platform holds and no runner does. Full design: `docs/architecture/SIDECAR.md`.

**What the model's commands cannot reach:** the platform API, the host machine, the network of another sandbox, the run token, the model's credential, or a connection's credential, which only the runner of that connection's own local integration receives.

### What a run shares with its child runs

A run launches child runs with the `start_run` tool of `@appstrate/platform`. Its `workspace` argument decides the sandbox of a child that declares a local integration.

**`workspace: "shared"` (the default).** The child works in the sandbox its parent works in. Nothing isolates the two from each other there:

- **Files.** They share the whole workspace. Each can read, change and delete the other's files. The `.runs/<runId>/` folder where the platform places a child's files only sorts them, it protects nothing.
- **Machine.** They share the runner containers (or the microVM): processes, memory, CPU and run size.
- **Network.** They share the sidecar and what it lets out.

So a child that follows an injected instruction can tamper with its parent's work, and the reverse. What stays separate:

- **The model's context.** Each run has its own loop in the platform process.
- **The tools.** The platform exposes to each run the tools its own agent selects. The sidecar itself does not know that selection.
- **The records.** Each tool call is recorded on the run that made it, proved by that run's own token.
- **The credentials.** Sharing starts no runner and adds no credential. The launch is refused (`run_tree_sandbox_mismatch`) unless the sandbox already runs every local integration of the child, at the same version, with the same connections and settings.
- **Tenants.** A child has its parent's actor, space and organization, so a sandbox never serves two of them.

**`workspace: "separate"`.** The child gets a sandbox of its own: its files, runners, sidecar and network. Use it for a child that reads untrusted content. The launching agent chooses, no instance setting forces it. An administrator can block `start_run` for an organization or a space.

Runs launched any other way (the API, a schedule, the chat, the MCP server) never share a sandbox with the run or conversation that launched them. Full design: `docs/architecture/RUN_TREES.md`, "Shared sandbox".

---

## Layer 1 — Network Isolation

**Files:** `apps/api/src/services/orchestrator/docker-run-resources.ts`, `apps/api/src/services/orchestrator/docker-sandbox-backend.ts`, `sandbox/sidecar/integration-runtime-adapter-docker.ts`

Each sandbox gets a dedicated internal Docker network (`appstrate-exec-{runId}`):

- **Sidecar** — created on the platform's shared egress network, then joined to the run network under the alias `sidecar`. It alone reaches the platform API.
- **Runners** — attached to the run network only. Their one way out is a listener of the sidecar, bounded by their connection's rendered `authorized_uris` (`docs/architecture/SIDECAR.md`, "Runner egress allowlist").

```typescript
// docker-run-resources.ts — the run network has no route out
docker.createNetwork(networkName, {
  internal: true,
  labels: {
    "appstrate.run": runId,
    [SANDBOX_DEADLINE_LABEL]: String(options.deadline),
  },
});
```

**Why this matters:** Even if model-written code discovers internal URLs or tokens via prompt injection, it has **no network route** to reach them: the run network is internal, and the forward proxy of a `network: "proxy"` runner refuses internal addresses. Runners of one run can still reach each other over the run network; `docs/architecture/SIDECAR.md` states that residual.

**Standard:** This implements the network segmentation controls described in **NIST SP 800-190** (Application Container Security Guide) Section 4.4, and the micro-segmentation principle from **NIST SP 800-207** (Zero Trust Architecture).

---

## Layer 2 — Credential Brokering

**Files:** `apps/api/src/services/run-loop/tool-sources/api-source.ts`, `apps/api/src/services/credential-proxy/`, `sandbox/sidecar/integration-credentials-source.ts`, `apps/api/src/routes/internal.ts`

Credentials are **never** passed to the model — not in its context, not in the environment of the sandbox where its commands run. An `api_call` is served by the platform: the credential is injected in the API process, for the call. Only the runner of a local integration receives a credential, its own connection's, which the sidecar delivers (in the runner's environment or through a per-run MITM proxy that injects it); the `@appstrate/sandbox` runner, where the model's commands run, has no connection.

### How the agent makes authenticated API calls

The model calls typed tools the run loop exposes (`apps/api/src/services/run-loop/tool-sources/`). There is no shell-level path to a credential.

The outbound-call tool is **namespaced per integration**: an integration with namespace `gmail` exposes `gmail__api_call` (and `gmail__api_upload` when its auth declares `upload_protocols` and the run has a workspace). There is no global call tool — the namespace is what binds a call to one integration's credentials and one authorization allowlist. Alongside them the run exposes the tools the agent selects from its integrations as `{ns}__{tool}`: a remote server's through the credential proxy, a local one's through the sidecar's `/mcp`; those of `@appstrate/platform` (`appstrate_platform__run_history`, …), when the agent declares it, are served by the platform's run MCP server.

```ts
// What the agent actually calls (not curl, not bash)
gmail__api_call({
  method: "GET",
  target: "https://gmail.googleapis.com/gmail/v1/users/me/messages",
});

appstrate_platform__run_history({ limit: 5, fields: ["state"] });
```

An `api_call` is checked against the run's access rule (`run-integration-access.ts`), then sent through the credential proxy's core (`proxyCall`) on the run's bound connection, which:

1. **Resolves** the connection and its credential, in the API process
2. **Substitutes** the `{{field}}` placeholders the call wrote in the URL, a header or, when asked, the body
3. **Validates** the resolved URL against `authorized_uris` (see [Layer 3](#layer-3--url-authorization))
4. **Forwards** the request to the target API, the credential injected where the integration's manifest declares it (a header or a query parameter)
5. **Returns** the response as a structured MCP result — text inline, or a `resource_link` the loop reads back on demand when it is binary or large. For a credential sent as a query parameter, a `name=value` pair repeating it in a response header reads `name=REDACTED`; the value alone, and the body, are relayed as the upstream wrote them

### What the agent sees vs. what is transmitted

| Component   | Agent sees                                                           | Wire (to target API)                   |
| ----------- | -------------------------------------------------------------------- | -------------------------------------- |
| Tool call   | `{ns}__api_call({ method, target })`                                 | — (served in the platform process)     |
| URL         | `https://gmail.googleapis.com/...`                                   | `https://gmail.googleapis.com/...`     |
| Auth header | (not supplied — injected server-side)                                | `Bearer ya29.a0AfH6SM...` (real token) |
| Response    | MCP `CallToolResult` — text body or `resource_link` for binary/large | —                                      |
| Credentials | Never                                                                | Substituted by the platform            |

### Credential access is scoped and audited

The platform enforces additional controls, on an `api_call` and on the credential fetch a sidecar makes for a local runner (`/internal/integration-credentials/{scope}/{name}`):

- **Run must be active** — tokens for completed/failed runs are rejected (`internal.ts`)
- **Integration must be declared and active** — `assertRunDeclaresIntegration` (`apps/api/src/services/run-integration-access.ts`) rejects an integration absent from the `dependencies.integrations` of the definition the run executes, or not active in the run's space. The credential fetch also refuses any source that is not local (`assertRunLocalIntegration`, `internal.ts`) and any connection the run did not bind (`requireRunBoundConnection`).
- **Access is logged** — every credential fetch is logged with the run, integration and connection ids and the resolved auth and delivery-plan counts
- **Connection health is a heuristic, not a control** — the consecutive-401 count that flags an unrefreshable connection `needs_reconnection` (`INTEGRATION_REFRESH_MAX_FAILURES`) moves with whatever an allowed caller sends: a member whose run binds a shared connection (through the credential proxy, or through the sidecar for a local runner) can provoke 401s on an allowlisted endpoint until the owner must reconnect, and a 2xx from an allowlisted endpoint that ignores auth resets the count. The count is consecutive as reported: a run ends only the streaks it knows of, so rejections counted by other runs or by the platform proxy are not ended by this run's successes
- **A personal model connection is held by its owner; a personal key goes only to its configuration's endpoint** — the run loop's token door (`resolveRunOAuthToken`, `services/model-providers/token-resolver.ts`) gives a subscription's token only to a run pinned to that credential: a personal one only to a run whose payer owns it (every other run, API-key runs included, gets 403), an organization one to any run of the organization pinned to it.

  The token stays in the platform process and never enters a sandbox.

  A personal API key goes only to the endpoint of the model configuration it joins, which an administrator fixed (`model_configs.base_url`, changeable only while the configuration has no connection): a member never chooses where their own secret is sent.

  Ownership, creation and reconnection: `docs/architecture/RBAC_PERMISSIONS_SPEC.md` §3.7. Whom a credential serves: `docs/architecture/MODEL_ALIASES.md`, "Who pays". What an organization subscription means for the vendor's terms: `docs/architecture/SUBSCRIPTION_COMPLIANCE.md` §1.5.

### Credentials used from outside the sandbox

**Files:** `apps/api/src/routes/credential-proxy.ts`, `apps/api/src/services/credential-proxy/`

A caller outside the platform — a remote runner executing a run (`appstrate run`), a script, a code agent over MCP — reaches a connection through the platform credential proxy (`/api/credential-proxy/proxy`), which injects the credential server-side and returns the upstream's response. The secret never leaves the platform on this path either. What bounds it:

- **Bearer only.** An API key or an OIDC-issued JWT; a cookie session is refused, so a page a logged-in user visits cannot trigger an upstream call.
- **Two permissions; `credential-proxy:call` implies `credential-proxy:call-own`.** A call made for a run (`X-Run-Id`) requires `credential-proxy:call` and that the run be the caller's own, in flight, and executed by the caller: a run the platform executes uses its connections inside the platform, and naming it here is a `403`. Launching runs (`agents:run`) does not open this path, since a run can bind a connection a colleague shared, and neither does `credential-proxy:call-own`. A call outside a run requires either permission. Who holds each: `docs/architecture/RBAC_PERMISSIONS_SPEC.md` §3.4.
- **Outside a run, the caller's own connections, and with `credential-proxy:call` those usable in the space.**

  A caller holding `credential-proxy:call-own` alone reaches their own connections, and an integration under an enforced organization default is not reachable to them outside a run at all (`403 call_permission_required`). A caller holding `credential-proxy:call` reaches the connections usable in the space, their own and those shared into it, through the resolver's cascade without pins, organization defaults enforced and soft applied: the rows a run in the space binds for that caller.

  A shared connection is used when the call names it or an organization default designates it, never by fallback, and an enforced default binds only its own members.

  A connection out of the caller's reach, named, answers as an id that does not exist does (`404 credential_not_found`, or `400 connection_not_in_org_default` under an enforced default), so the answer cannot be used to find a colleague's connection.

- **The same URL policy as a run's `api_call`** (Layer 3): `authorized_uris`, the exfiltration guard and the SSRF tiers, on the target and on every redirect hop.
- **What describes the platform's own inbound request is never sent upstream.** The proxy sends upstream neither a header of the platform's own inbound request, the caller's platform credential included (`packages/connect/src/platform-request-headers.ts` is the authority for the names), nor one of its own control headers. An upstream's `Set-Cookie` is kept in a server-side jar and never relayed.
- **The connection listing carries no credential value.** The answer of `GET /api/credential-proxy/connections` reaches a model's context over MCP: an `authorized_uris` entry templated on a credential field is returned as the manifest declares it, and the caller names the field as a placeholder the proxy fills in server-side.
- **Every call that may have sent a credential, and every MCP operation reaching an unauthenticated server outside a run or in the server sync, is journaled** (`connection_calls`): who acted, with which connection and key, for which run, the method, host and outcome, and for an MCP exchange its JSON-RPC method, the tool called and whether it failed; in a run the platform hosts, the id of the model's tool call too, whose arguments and response stay in the run's transcript.

  Outside a run, an MCP operation (a remote server's listing, a typed tool's call, the server sync) is one row however many exchanges it took, and never none once one of them may have sent the credential, a refused handshake included.

  The connection's owner reads the calls made with it, and a holder of `integrations:configure` those made in their space, connectionless ones included.

  The journal is a record, not a control: it is written best-effort and covers this proxy and that direct path only.

- **A space admin can close it outside a run.** With `spaces.credential_proxy_open = false` (`PATCH /api/spaces/{id}`, `space-settings:write`), every door that reaches a connection's credential outside a run (and the tool listing and call of an unauthenticated integration's server) — `GET /api/credential-proxy/connections`, `GET /api/credential-proxy/tools`, `POST /api/credential-proxy/tools/call`, `/api/credential-proxy/proxy` without `X-Run-Id`, and the authenticated `POST /api/integrations/{packageId}/discover` (the sync of an unauthenticated server is not closed) — answers `403 credential_proxy_closed`, whatever the caller's role, organization owners included.

  The rule is one function every door calls (`reachOutsideRun`, `services/credential-proxy/access.ts`), and the MCP module reads the same function (`reachOutsideRunIfPermitted`) to tell a space that closes the proxy from a role that lacks it, rather than the space's column.

  Runs are unaffected, and a member allowed to launch an inline run can still have an agent make the call inside it. A personal space keeps the proxy open.

- **Over MCP the proxy is one declared tool and one discovery kind, not an operation**: `call_integration_tool` and the `integration_tool` kind of `search`/`describe` are offered only to a bearer caller holding `mcp:invoke` and `credential-proxy:call-own` or `credential-proxy:call`, in a space that leaves the proxy open. `/api/credential-proxy/proxy`, `GET /api/credential-proxy/tools` and `POST /api/credential-proxy/tools/call` are kept out of the operation catalog (`isExcludedOperation`, `apps/api/src/modules/mcp/catalog.ts`), so `invoke_operation` cannot reach them; the tool and the kind re-enter those routes in-process, under their guard, rate limit, access rule and journal.
- **Third-party text reaches the model, contained.** A remote MCP server's tool names, descriptions and input schemas, and every upstream answer `call_integration_tool` relays, are written by a third party and shown to the model.

  Descriptors are sanitised and bounded before they are listed (`sanitiseToolDescriptor`, `@appstrate/mcp-transport`): hidden Unicode is stripped, the description is cut at 2048 bytes, and the input and output schemas share an 8192-byte budget that an oversized descriptor meets by degrading, never by being dropped (the output schema goes first, then the input schema's documentation keywords, then the input schema itself, which becomes `{ type: "object" }` with a note in the description that the server validates the arguments), so the size reaching the model stays bounded and the tool stays callable. Each step taken is reported (`schema_reduced` on the credential-proxy listing, a `tool_descriptor_reduced` warning in a run).

  Before a call, the agent loop checks and converts the types, required properties, enums and bounds the input schema declares; the server validates the arguments (MCP: servers MUST validate all tool inputs). A tool name over 128 characters is dropped and at most 500 tools are read per server; a server's JSON-RPC error message is cut at 512 characters and returned as `mcp_error.message`, labelled the server's own text, and every server-authored string the platform logs (an error message, a transport warning) is cut to the same bound.

  A relayed result keeps no reserved `_meta` key, on the result or on any of its content blocks — a key whose prefix (the part before its first `/`, compared in any case) is the platform's own (`dev.appstrate`) or MCP's (`modelcontextprotocol` or `mcp` as its first or second label: `mcp/`, `io.modelcontextprotocol/`, `dev.mcp/`, `api.modelcontextprotocol.org/`) — so a server cannot forge a marker the platform or the protocol would read as its own (`stripReservedResultMeta`, `packages/mcp-transport/src/sanitize.ts`).

  The bearer of a chat message is offered `call_integration_tool` and the `integration_tool` kind of `search` and `describe` (`proxyAcceptsCredential`, `modules/mcp/router.ts`), so an upstream link is stopped from becoming a connect card in the chat itself (`offerScopeOf`, `packages/core/src/connect-offer.ts`): a relayed result is marked and passed on with no card, `call_integration_tool` offers only the platform's own refusals and never an upstream `body` or `headers`, and `search` and `describe` redact the links of anything a server or a member wrote and offer none. The bearer of any other run that acts in Appstrate (`apps/api/src/lib/run-bearer.ts`, the same for both) is offered the same tools: its results go through the same redaction, and no link is ever offered, since nobody reads the run as it goes. What that bearer is and what it can do: `docs/architecture/RBAC_PERMISSIONS_SPEC.md`, §7.4.

  Of the upstream's descriptor, only its display name is relayed: `title`, else `annotations.title`, both sanitised by `sanitiseToolDescriptor` (hidden Unicode and control characters stripped, cut at 512 bytes), as the credential-proxy listing's `title` and the title of a `call_integration_tool` result's presentation (`_meta["dev.appstrate/presentation"]`). Its behaviour hints are not: `call_integration_tool` stays annotated destructive and open-world.

  None of this makes the text trustworthy: what the model does with it is bounded by the caller's permissions, not by the text.

The rule in full (selection order, refusals, the journal's two read doors and its limits): `docs/architecture/INTEGRATIONS_RUNTIME.md`, "AFPS Integrations — platform credential proxy (`/api/credential-proxy/*`)".

### Credential encryption at rest

Credentials are stored in PostgreSQL using a **versioned envelope** that encodes the active key id alongside the AES-256-GCM payload:

```
v1:<kid>:<base64(iv ‖ authTag ‖ ciphertext)>
```

- `CONNECTION_ENCRYPTION_KEY` — 32-byte (base64) primary key used for new ciphertexts.
- `CONNECTION_ENCRYPTION_KEY_ID` — kid embedded into newly-encrypted blobs (default `k1`, `/^[A-Za-z0-9_-]{1,32}$/`). Stable across deploys; only flip when promoting a freshly-rotated key.
- `CONNECTION_ENCRYPTION_KEYS` — JSON map `{ kid: base64-32B-key }` of retired keys held for **decrypt-only** during a rotation window.

**Rotation playbook**: add the new key to `CONNECTION_ENCRYPTION_KEYS` under a fresh kid → flip `CONNECTION_ENCRYPTION_KEY_ID` and replace `CONNECTION_ENCRYPTION_KEY` with the new value → restart → re-encrypt the rows still under the old kid with `bun scripts/rekey-encrypted-columns.ts --apply` → drop the retired kid from `CONNECTION_ENCRYPTION_KEYS`.

The same envelope guards the sink secrets that authenticate remote runners (`runs.sink_secret_encrypted`).

### Why not pass credentials as environment variables?

Appstrate never puts a credential in the environment where the model's commands run:

1. **Prompt injection can read env vars** — `env`, `printenv`, `/proc/self/environ` are trivially accessible to any agent with shell access
2. **LLM context contains env vars** — many agent frameworks log or include environment context in the LLM conversation
3. **Credentials persist in container metadata** — `docker inspect` reveals all env vars even after the container exits

The one environment that may hold a credential is that of a local integration's own runner, when its manifest declares env delivery. Brokering keeps a credential in the platform's memory for the duration of a call, and in a sandbox only inside the runner of its own local integration.

**Standard:** This architecture follows the **sidecar proxy pattern** as defined by Microsoft Azure Architecture Patterns and operationalized by the CNCF ecosystem (Envoy, Istio, SPIFFE/SPIRE). The credential injection model mirrors Envoy's Secret Discovery Service (SDS) — the credential is delivered to the proxy, not to the caller. OWASP's Kubernetes Top 10 (K08:2022) explicitly documents this pattern: _"a sidecar container authenticates with the secrets manager, retrieves the secret"_ without exposing it to the application container.

---

## Layer 3 — URL Authorization

**Files:** `packages/afps-runtime/src/resolvers/api-call-engine.ts`, `apps/api/src/services/credential-proxy/`, `apps/api/src/services/integration-credentials-resolver.ts`

Every outbound request made with a connection's credential is validated against an allowlist of authorized URL patterns. This prevents an agent from using valid credentials to call unintended endpoints.

### How it works

Each auth of an integration manifest declares `authorized_uris`:

```json
{
  "authorized_uris": ["https://gmail.googleapis.com/*", "https://www.googleapis.com/upload/*"]
}
```

Every `api_call` path (a run's `api_call` and the platform credential proxy, which share one core, and `appstrate run`) validates the fully-resolved URL (after `{{variable}}` substitution) against the patterns rendered for the connection **before** making the request, and again on every redirect hop (`fetchApiCall`, `packages/afps-runtime/src/resolvers/api-call-engine.ts`):

```typescript
const inAllowlist = (url: URL) => authorizedUris.some((p) => matchesAuthorizedUriSpec(p, url.href));
```

`matchesAuthorizedUriSpec` (`packages/afps-shared/src/authorized-uris.ts`) compares the target with its userinfo and fragment stripped and fails closed on a target that does not parse. In a pattern, `*` matches within one path segment and `**` any substring, except in the host, where no wildcard crosses the `/` that ends it; a scheme glob matches scheme characters only. A redirect to an origin the allowlist does not name loses the credential, and an https→http hop always does.

**Unauthorized requests are refused with a 403-class error that names the declared entries** (never a rendered one, which may be a secret). The platform proxy answers `403 unauthorized_target`; the refusal's message reads:

```text
Integration "gmail": URL not in authorized_uris allowlist. Allowed: https://gmail.googleapis.com/*, https://www.googleapis.com/upload/*
```

### Defense against credential misuse

Without URL authorization, an agent with Gmail OAuth credentials could call any Google API endpoint — Drive, Calendar, Admin SDK — using the same token. The `authorized_uris` constraint scopes each credential to its intended API surface.

**Standard:** This implements the principle of **least privilege** as defined in **NIST SP 800-53 Rev 5** control **AC-6** (Least Privilege). The URL allowlist acts as a Policy Enforcement Point in the **NIST SP 800-207A** Zero Trust model for cloud-native applications.

---

## Layer 4 — Container Hardening

**Files:** `sandbox/runners/*/Dockerfile`, `sandbox/sidecar/Dockerfile`, `apps/api/src/services/docker.ts`, `sandbox/sidecar/integration-runtime-adapter-docker.ts`

### Non-root execution

Every container of a sandbox runs as a non-root user:

```dockerfile
# Runner container (sandbox/runners/pi/Dockerfile)
USER runner:runner

# Sidecar container (sandbox/sidecar/Dockerfile)
USER nobody:nobody
```

Runners are created with `--cap-drop ALL`, `--security-opt no-new-privileges` and `--user` set to the runner uid, whatever their image says. The sidecar runs as root only when it must reach the Docker engine, to spawn the runners or serve a workspace, with the socket mounted and `CapDrop: ["ALL"]` kept (`sidecarSocketOverrides`, `apps/api/src/services/orchestrator/docker-run-resources.ts`).

### Resource limits

Docker resource constraints prevent resource exhaustion attacks:

| Container                           | Memory       | CPU          | Processes |
| ----------------------------------- | ------------ | ------------ | --------- |
| Sidecar                             | 256 MB       | 1 vCPU       | 256       |
| Sized runner (`@appstrate/sandbox`) | the run size | the run size | 256       |
| Other runners                       | 256 MB       | —            | 128       |

```typescript
// apps/api/src/services/orchestrator/constants.ts
export const SIDECAR_MEMORY_BYTES = 256 * 1024 * 1024;
export const SIDECAR_NANO_CPUS = 1_000_000_000;
```

### Ephemeral containers

A sandbox is created for the run that starts it and removed when that run ends; the child runs still working in it are cancelled first. The loop's `finally` closes its tool sources, which flushes the sandbox's call journal and stops the sandbox (`stopSandboxBounded`, `apps/api/src/services/run-loop/sandbox-session.ts`). A sandbox the platform lost does not outlive its run: the sidecar ends itself at the sandbox's lifetime ceiling, the Docker backend enforces the same deadline from the host, the sandbox reconciler stops the sandbox of a finished run, and boot removes what a previous process left.

### Container labeling

All managed containers are labeled for auditability:

```typescript
Labels: {
  "appstrate.run": runId,
  "appstrate.adapter": adapterName,
  "appstrate.managed": "true",
}
```

**Standard:** These controls align with the **CIS Docker Benchmark v1.8.0** recommendations: non-root users (Section 4.1), resource limits (Section 5.10-5.11), container labeling (Section 5.13), and minimal container lifetime.

---

## Layer 5 — Platform Authentication

### User authentication

Every request outside the public paths is authenticated by one pipeline (`applyAuthPipeline`, `apps/api/src/lib/auth-pipeline.ts`), in this order: the strategies the modules contribute (OIDC tokens), a bearer API key, then the Better Auth session cookie, verified server-side. A header honoured under one method only is refused under the others.

Users sign in with email and password, or with Google, GitHub or Microsoft when the operator configures them. No social provider is trusted for account linking: a link requires the provider to assert that the email is verified (`packages/db/src/auth.ts`). Email verification is opt-in (requires SMTP configuration).

Changing or resetting a password ends the account's other sessions and invalidates its stored password-reset links, magic links, in-progress social-account links and unredeemed model-provider pairing tokens (`packages/db/src/credential-change.ts`); with the OIDC module, also its OAuth refresh and access tokens (`offline_access` included), CLI sessions and device codes (`apps/api/src/modules/oidc/services/credential-change.ts`). A change keeps the session that made it; a reset (`/api/auth/reset-password` or the hosted `/api/oauth/reset-password` page) ends every session. Deliberately not ended:

- API keys, which act as their creator rather than as a session: review them in the settings after a reset;
- SSE streams already open;
- linked sign-in methods (a social account linked from another session stays linked): review them in the security settings after a reset;
- emailed verification and change-email links, signed tokens with nothing stored. A verified account's change of address is approved from its current address first; an unverified account's link goes straight to the new address and signs in when opened, for up to one hour;
- a first password set on a social-only account (`POST /api/profile/password`), which replaces nothing;
- an OAuth access token already issued as a JWT, valid until it expires (one hour by default);
- with `AUTH_SESSION_COOKIE_CACHE_SECONDS` above 0 (default 0), a revoked session whose cached copy has not expired: it passes every authentication check until then (approve a device code, create an API key, link an account).

### Organization context verification

An organization-scoped route resolves its organization from the credential when it pins one, else from the `X-Org-Id` header, and refuses a disagreement (`requireOrgContext`, `apps/api/src/middleware/org-context.ts`). The caller must be a member of that organization, else `403`.

### Run tokens (sandbox-to-platform)

Internal endpoints (`/internal/*`) take the run token as a bearer: the run id signed with `RUN_TOKEN_SECRET` (HMAC, `lib/run-token.ts`). A sandbox's sidecar holds it; a runner does not. This token is:

- **Verified before any database read** — a token the platform did not sign is a `401`
- **Time-bound** — only valid while the run status is `running`
- **Scope-limited** — only grants access to credentials for services declared in the agent manifest
- **Bound to one run** — signed for one run id, and usable as many times as needed while that run is going

```typescript
// lib/verify-run-token.ts
const runId = parseSignedToken(rawToken);
if (!runId) {
  throw unauthorized("Invalid run token");
}
// … the run row is read by that id …
if (run.status !== "running") {
  throw forbidden("Run is not running");
}
```

### Permission guards (RBAC)

Privileged operations (package import, configuration, deletion, …) are gated on a
**permission**, not on a role name. There is no `requireAdmin()` / `requireOwner()`
middleware: role → permission expansion happens in the pipeline, and every route
asserts the concrete permission it needs.
The single runtime path is `makePermissionGuard` in
`packages/core/src/permissions.ts`, wrapped by three typed façades —
`requirePermission` (`apps/api/src/middleware/require-permission.ts`, core +
module resources), `requireCorePermission`, and `requireModulePermission`:

```typescript
// packages/core/src/permissions.ts — the one guard everything delegates to
export function makePermissionGuard(required: string) {
  return async (c, next) => {
    const perms = c.get("permissions") as ReadonlySet<string> | undefined;
    // Fail-closed: missing Set, non-Set value, or missing entry all deny.
    if (!perms || typeof perms.has !== "function" || !perms.has(required)) {
      _denialHandler?.({ required, c }); // best-effort audit, never escalates to 500
      throw forbidden(`Insufficient permissions: ${required} required`);
    }
    return next();
  };
}

// Call site — apps/api/src/routes/*.ts
router.post("/path", requirePermission("agents", "write"), handler);
```

**Two levels, one Set.** Every permission string belongs to exactly one level
(`docs/architecture/RBAC_PERMISSIONS_SPEC.md` §3.4): an ORG role
(`owner`/`admin`/`member`/`guest`) grants org-level strings; a SPACE role — one
of the five presets (`admin`/`builder`/`operator`/`runner`/`viewer`) or one of the
org's own bundles — grants space-level ones. The pipeline therefore writes three
context keys instead of one:

| Key              | Written by                                  | Value                                                                                                 |
| ---------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `orgPermissions` | auth pipeline, once the org role is known   | the org-level effective set                                                                           |
| `scopeCeiling`   | auth pipeline                               | an API key's `scopes`, an OIDC scope claim; `undefined` for a cookie                                  |
| `permissions`    | auth pipeline **and** `requireSpaceContext` | `ceiling(orgPermissions)`, then `ceiling(orgPermissions ∪ spacePermissions)` once a space is resolved |

`makePermissionGuard` keeps reading `permissions` and nothing else. **The
ceiling is applied on every write of that key**, never once at the edge, so a
bearer scoped to `runs:read` cannot inherit `org:delete` from the subject behind
it — and a route outside a space context sees org-level strings only, which is
why a space-level guard can never be satisfied on an org route.

A module may add org-level strings to `orgPermissions` for ONE named principal
rather than for a role (`principalPermissions`, RBAC spec §4.2 — the billing module's
billing managers): each module declares up front what it may ever grant, anything else
its resolver returns is dropped, the strings may never be API-key- or
end-user-grantable, and the surface is evaluated for session-shaped callers
only, so no delegated credential can carry such a grant. The answers are cached
per `(orgId, userId)` behind a 10s TTL and dropped across replicas by the
granting module's own `invalidatePrincipalPermissions(orgId, userId)`, which
names one principal per call — there is no org-wide form, because the cache is
keyed by that pair rather than prefixed by org.

`applySpacePermissions(c, space)` (`middleware/space-context.ts`) is the single
place the space slice is added: it loads the caller's `space_members` row, runs
the resolver, and refuses with 403 `not_a_space_member` (or 404 for a `private`
space) when there is no role. It is exported: the in-tree `mcp` module calls it
directly, and a module gating a space-level resource on a route family the
platform does not space-scope reaches it through the core seam
`enterSpaceContext` (`chat`, `webhooks`) — a module that skips both holds no
space-level string, so its own guard fails closed.

Four properties matter for the threat model:

- **Fail-closed.** An absent or malformed permission set denies; it never falls
  through to a role comparison.
- **Denials are audited exactly once.** The handler is registered at boot
  (`installPermissionAuditLogger`), and a throwing audit handler is swallowed so
  an authz denial can never be converted into a 500 that masks the 403.
- **A credential can never exceed its ceiling.** Both halves of the union are
  intersected with `scopeCeiling` on the way into `permissions`, including an
  empty OIDC scope claim. An act authorized by ownership rather than a role
  grant (a user's own connections and pins under `/api/me`, notifications,
  staged uploads, a file's creator lifecycle) reads `scopeCeiling` directly
  through `requireCeiling` / `requireAnyCeiling` / `ceilingAllows` (RBAC spec
  §7.1).
- **Modules cannot widen core.** A module gates on core resources through
  `requireCorePermission` (typechecked against the core catalog) and on its own
  through `requireModulePermission`; the role→permission policy lives in
  `apps/api/src/lib/permissions.ts` and its level table in
  `@appstrate/core/permissions`.

### Orphaned run recovery

On platform startup, any run left in `pending` or `running` that no live instance heartbeats is finalized through `synthesiseFinalize` → `finalizeRun`, with the error a stopping process sets on the runs it still hosts (`PLATFORM_STOPPED_RUN_ERROR`, `services/run-loop/platform-stop.ts`). Routing through the canonical terminal-state pipeline (rather than a direct `UPDATE`) ensures the `onRunStatusChange` event fires for every orphan, so billing and observability modules see the exact same lifecycle whether a run terminated cleanly, was cancelled, timed out, or was killed by a server crash. A run token stops working with its run, so none left by a crash stays valid (`finalizeOrphanedRuns`, `apps/api/src/lib/boot.ts`).

**Standard:** This multi-layer authentication model implements the access control architecture described in **NIST SP 800-207** (Zero Trust Architecture): per-request verification, no implicit trust, and session-scoped credentials with automatic expiration.

---

## Layer 6 — Data Isolation (Two-Tier Scoping)

**Files:** `apps/api/src/middleware/org-context.ts`, `apps/api/src/middleware/space-context.ts`, `apps/api/src/services/state/`, all route handlers

Data access uses a **two-tier isolation model**: all resources are scoped by `orgId`, and space-scoped resources are additionally scoped by `spaceId`. The org-context middleware (`X-Org-Id`) validates organization membership, and the space-context middleware (`X-Space-Id`) validates the space belongs to the org.

Belonging to the org is not enough to enter one of its spaces: the same middleware then resolves the caller's role in that space from the `space_members` row (or from the org role, or from an `open` space's default) and refuses when there is none — 403 `not_a_space_member`, or 404 for a `private` space, which must not confirm its own existence to a non-member. So the second tier filters rows by `spaceId` **and** gates entry to the space, and a `guest` reaches exactly the spaces someone put them in.

| Table                                               | Scoping                       |
| --------------------------------------------------- | ----------------------------- |
| `runs`, `package_schedules`, `webhooks`, `api_keys` | Org + Space                   |
| `transcript_entries`                                | Org + its run or conversation |
| `space_packages`                                    | Space                         |
| `packages`                                          | Org                           |

Who may read or write each is a permission, not a table rule: `docs/architecture/RBAC_PERMISSIONS_SPEC.md` §3.

Credential connections carry the same model with a per-actor owner on top, so they get their own row:

| Table                     | Scoping     | SELECT                          | INSERT                  | UPDATE                                | DELETE |
| ------------------------- | ----------- | ------------------------------- | ----------------------- | ------------------------------------- | ------ |
| `integration_connections` | Org + Space | Owner, or shared into the space | Own user + space member | Owner (metadata: + target's governor) | Owner  |

Five things that row cannot say in a cell:

- **`Scoping` is `Org + Space`.** `org_id` is NOT NULL; `space_id` is set for a space-scoped row (owned by an end user, written by a delegated credential — API key, third-party token, a space-confined bearer — or another kind `docs/architecture/SPACES.md` → Connections lists), and `NULL` for an org-scoped row, which is served only in the spaces its minting client reaches (`packages/db/src/schema/integrations.ts`). Where a row binds is ONE predicate, `services/connection-reach.ts`; `docs/architecture/SPACES.md` → Connections is the authority.
- **Reads admit shared rows; writes never do.** A connection's owner is exactly one of `user_id` / `end_user_id` (DB CHECK `integration_conn_exactly_one_owner`), only a member's can be shared (`assertConnectionShareable`), and a row in `integration_connection_shares` for a space widens **use and reads** to any actor in that space only — `usableInSpace` on SELECT vs `ownRowInSpace` (`actorFilter`) on UPDATE/DELETE (`services/connection-reach.ts`, `lib/actor.ts`). Use means a run of that actor, or a call of theirs to the platform credential proxy outside a run when they hold `credential-proxy:call`: holding `credential-proxy:call-own` alone, such a call reaches the actor's own rows only (`ownUsableInSpace`; "Credentials used from outside the sandbox" above).

  A space blocking user connections for the integration (`block_user_connections`) binds an actor's own row only when it is shared into that space or was made there.

  `listIntegrationConnections` (`services/integration-connections.ts`) returns the rows the caller does not own with `identity_claims: null`, `origin_space_id: null`, `shared_here` for the current space and no `shared_space_ids` — another member never learns where else a row is shared.

  A pin or org-default write naming a connection it may not pin — unknown, not reaching the space, of another integration, not shared into the space (admin pin, org default), or neither the caller's own nor shared (member pin) — answers one `404` whatever the reason, its message depending only on the caller (`validatePinTargets`, `services/integration-pins-service.ts`), so a pin write cannot tell a colleague's private connection id from a made-up one.

- **The UPDATE cell has two answers.** A credential rewrite is owner-only in SQL (`persistCredentialBundle`'s `update-owned` target, scoped by `ownRowInSpace`, `services/integration-connections.ts`), and a delegated credential's — carried through the OAuth state and the connect token — touches only a row scoped to its space (`403` on an org-scoped one). The label edit — `PATCH /api/integrations/{packageId}/connections/{connectionId}` from a space, `PATCH /api/me/connections/{connectionId}` for the owner — is one service function (`renameConnection`, `services/integration-pins-service.ts`): renaming an org-scoped row is the owner's alone, and a governor renames only a row scoped to their space.

  A share is one `integration_connection_shares` row per (connection, space), written by `PUT` and removed by `DELETE …/connections/{connectionId}/shares/{spaceId}` on either door (`shareConnection` / `unshareConnection`, `services/connection-shares.ts`). Only the owner adds one: a space of the row's org it may serve (a space-scoped row: its own space only), else `400 invalid_share_target`, where the owner holds `integrations:connect` (`403`); a space that blocks user connections for the integration also takes `integrations:configure` there (`403 connection_blocked_by_admin`).

  The owner removes any; an `integrations:configure` holder in the request space removes only that space's (`403` for another).

  A credential bound to a space (an API key, a space-bound token) shares into and withdraws from that space only (`403` for another), renames only that space's rows, and cannot delete an org-scoped row. Each add and removal is audited in its target space (`integration.connection.share_added` / `share_removed`).

  Sharing an end user's connection is refused with `409 end_user_connection_not_shareable` (`assertConnectionShareable`, `services/space-members.ts`).

  Removing target T — like deleting the row — is refused with `409 connection_pinned` while an admin pin or an org default, enforced or soft, of T names the connection (`assertConnectionsUnpinned`, `services/integration-connections.ts`): each binds whole for every member of T. The guard and the write it protects share one transaction; a pin or default upsert racing it is not serialized against it, and a set it leaves naming a withdrawn connection fails its runs loudly with `pinned_connection_unavailable`, the state an access loss leaves too.

  Losing access to T — org exit, space member removal, a demotion, T closed — withdraws the owner's shares into T only, in the same transaction (`unshareConnectionsOfOwnersWithoutAccess`, `services/space-members.ts`), deliberately NOT stopped by that guard, and disables other actors' schedules of T naming the row; deleting a space withdraws it from every share.

  A share and an access loss serialize rather than each reading the other's pre-commit state: adding targets locks the owner's `org_members` row and each target space row and re-checks the owner's reach inside its transaction, refusing with `409 connection_owner_without_access` (the same `assertConnectionShareable`); a space member removal share-locks the space row, an org role change the spaces where the member shares a connection, and closing a space updates that row — so no connection stays shared into a space its owner lost. The unshare itself locks the rows it clears in id order, so two access losses clearing the same rows (an org exit, which takes no space lock, and a close) wait on each other rather than deadlock.

  The system token-refresh write-back is keyed by id alone (`persistCredentialBundle`'s `update-by-id` target), reached only from a row already resolved through a scoped read.

- **A schedule written for another member binds by name only what is shared.** A schedule fires as its actor (`actor.userId` / `actor.endUserId`), so its connections resolve with the ACTOR's reach, while the caller writing it may be another member.

  When the actor is another platform member, every write — armed or not (`assertScheduleOverridesReachable`, `services/schedule-connections.ts`) — lets the caller bind only what both reach: each connection id in `connection_overrides` must be a connection of that integration shared in the space, else `409 missing_integration_connection` with an `override_connection_unavailable` item — the same answer for a private row, another space's row or an unknown id, so the refusal cannot be used to probe for a colleague's private connections — and the write is never refused `must_choose_connection`: whether the actor holds one connection or several, the choice stays theirs (a fire binds their one connection, and disables the schedule over several, `connection_choice_invalid`).

  A set is exempt only when the write changes neither the actor nor that set, and an item about a connection of such a set that is not shared names no label or account, only the id the set already holds; changing the actor resets the picks.

  Such a write answers `warnings: null` whatever the fires will lack — the value a write that judged nothing answers, so it does not tell a withheld result from an empty one — because a writer who cannot act on the actor's connections has no business learning from the write what the actor holds of an integration; its errors keep the filtering above.

  Each fired run records every non-required integration the actor could not bind, with its warning code (`not_connected`, `must_choose_connection`, `auth_key_mismatch`, `integration_not_active`, or `integration_unbound` and the `source` layer that chose none) in `integrations_unbound`.

  That code does say whether the actor holds none, several, or only off-auth connections. It reaches the run's actor (the fire is attributed to it), holders of `runs:read-all` in the space (the `admin` and `builder` presets, and any custom role or API key granted it), every `run.started` webhook subscribed for that space or its organization (`integrationsUnbound`), and the `onRunStatusChange` handler of every loaded module; it never reaches the schedule write.

  The first fire does reach whoever reads the schedule and its runs, the writer included: over several own connections and no pin it records a failed run and disables the schedule (`disabled_reason: connection_choice_invalid`), which says the actor holds several, while one connection binds and none is `not_connected`.

  This limits what the WRITER names, not what the fire reaches: a fire resolves the actor's whole cascade, so a layer the writer did not name — the actor's own member pin, or their single own connection as the fallback — still binds a private connection of the actor (under an admin pin or an enforced default the fallback adds nothing, and the member pin counts only as an addition when the admin pin opens them). That reach is why governing such a schedule is restricted.

  A schedule running as another member lends that member's whole reach to every fire, so it is governed by org owners/admins on their own credential (`mayGovernScheduleActor`, `routes/schedules.ts`, `isUserPrincipal`).

  Any other caller — an API key or a third-party OAuth client included, whatever its scopes and its creator's role, so a prompt-injected agent holding `schedules:write` cannot lend itself a colleague's connections — `schedules:write` / `schedules:delete` notwithstanding, gets `403` on `actor` for naming such an actor, before the membership lookup (`assertMayGovern`), and `403` for any write to a schedule already running as one — a `PATCH` of any field, enabling and disabling included, or a `DELETE` — before the body is read (`assertMayGovern`); the member it runs as still writes it, and scheduling as oneself or as an end-user needs only `schedules:write`.

  A `PATCH` is a compare-and-set on the row's `updated_at`, which every schedule writer bumps (`updateSchedule`, `services/scheduler.ts`), so two concurrent writes cannot combine into a schedule neither was judged for: the second answers `409 schedule_modified_concurrently`.

  A fire replays nothing the row no longer holds: the queue job carries only the schedule id, and the fire reads the row, skipping (and unscheduling) a deleted or disabled one (`triggerScheduledRun`).

  An end-user actor is an identity the organization's application manages, so the caller may see and name the end-user's own connections.

  An actor who could never fire the schedule — not a member of the organization, unable to run agents in the space, or an end-user absent from it — is refused when the schedule is created, or updated while it is (or stays) enabled, with `400` on `actor` (`assertScheduleActorValid`, `services/scheduler.ts`), the check every fire repeats, so no connection is ever resolved on behalf of an identity that has no business in the space.

- **A connection label reveals nothing about another member's rows.** Labels are unique per owner — `(org, scope, integration, owner)`, unique index `idx_integration_conn_owner_label` — so a rename refused with `409 connection_label_taken`, or a label minted with a ` (n)` suffix (`firstFreeLabel`, `services/integration-connections.ts`), only ever reflects the caller's own connections. Two owners' rows may carry the same label; when one bound set holds both, the resolver suffixes the later ones ` (n)` in set order (`bindSet`, `services/integration-connection-resolver.ts`), so the run snapshot and the sidecar name them alike.

The space-context middleware resolves the space from the `X-Space-Id` header (session auth) or from the credential's own space, refuses a malformed id with a `400`, and looks it up within the organization (`apps/api/src/middleware/space-context.ts`, `apps/api/src/lib/space-lookup.ts`). Every space-scoped query then filters by both `orgId` and `spaceId`.

A pinned space (API key, OIDC JWT) wins over the header: when both are present and disagree the request is a **403**, so a bearer token scoped to space A cannot reach space B in the same org by sending `X-Space-Id: B`.

**Standard:** Two-tier org+space-scoped queries implement access control satisfying **NIST SP 800-53** controls **AC-3** (Access Enforcement) and **AC-4** (Information Flow Enforcement).

---

## Layer 7 — Input Validation

**Files:** `apps/api/src/services/schema.ts`, `apps/api/src/services/bundle-import.ts`

Request bodies and queries are validated with Zod, values described by a manifest's JSON Schema with AJV:

| Input                | Validation                                                                       | Location                                            |
| -------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------- |
| Package manifests    | Zod schema with slug regex, typed enums, required fields                         | `@appstrate/core/validation` (`validateManifest()`) |
| Agent input settings | AJV against manifest input schema                                                | `schema.ts:validateAgainstSchema()`                 |
| Run input            | AJV against manifest input schema                                                | `schema.ts:validateInput()`                         |
| Input files          | Per-file and per-run size limits, content sniffed against the declared MIME type | `uploads.ts`, `input-parser.ts`                     |
| Agent output         | Schema-typed `output` tool + AJV validation at ingestion                         | `schema.ts:validateOutput()`                        |
| Package imports      | Size limit, manifest validation, content validation                              | `bundle-import.ts`                                  |
| Package ids          | Slug regex in Zod and in a database CHECK                                        | `packages_id_format`                                |

**Output validation:** When an agent defines `output.schema`, the runner injects the `output` tool (`buildOutputExtension`, `packages/runner-pi/src/harness-tools.ts`) with the schema as its input schema — the model sees the exact JSON Schema in the tool definition and the tool call is AJV-validated by the runner. When the run ends, the platform re-validates the result against the schema (`run-event-ingestion.ts`); on mismatch — or when the agent never called `output` despite required fields — the run is marked **failed**. This dual-layer approach (tool-level + platform-level) prevents malformed output from being persisted as a successful run.

**Package signatures and catalog manifests:** a version export (`GET /api/agents/{scope}/{name}/bundle`) writes the version's catalog manifest (the jsonb row) over the archive's `manifest.json`, and drops the archive's `signature.sig` when the two differ (`withCatalogManifest`, `bundle-assembly.ts`), since the signature covers the archive's bytes: such a bundle is refused on import under `AFPS_SIGNATURE_POLICY=required`. `GET /api/packages/{scope}/{name}/{version}/download` serves the archive as published, which its integrity hash covers.

**Standard:** Input validation addresses **OWASP API Security Top 10** risks **API8:2023** (Security Misconfiguration) and aligns with **OWASP Top 10 for LLM Applications** **LLM05:2025** (Improper Output Handling).

---

## Layer 8 — Operational Safety

### Rate limiting

The authenticated limiter (`rateLimit`, `apps/api/src/middleware/rate-limit.ts`) keys on `method:route pattern:identity`, where the identity is the API key id when one authenticated the request and the user id otherwise — so a budget is per route AND per credential, and rotating between an API key and a session does not merge the two. Public routes use `rateLimitByIp` instead.

Representative limits, all read from the route registrations:

| Endpoint                                                          | Limit                                                   | Scope                |
| ----------------------------------------------------------------- | ------------------------------------------------------- | -------------------- |
| `POST /api/agents/{scope}/{name}/run` · `POST /api/responses`     | 20/minute, one budget                                   | Per agent and caller |
| `POST /api/packages/import` · `/import-bundle` · `/import-github` | 10/minute each                                          | Per user or API key  |
| `POST /api/agents/{scope}/{name}/schedules`                       | 10/minute                                               | Per user or API key  |
| `POST /api/runs/inline` · `/api/runs/inline/validate`             | `INLINE_RUN_LIMITS.rate_per_min` (60)                   | Per user or API key  |
| `POST /api/runs/remote`                                           | `PLATFORM_RUN_LIMITS.per_org_global_rate_per_min` (200) | Per user or API key  |
| `POST /api/uploads`                                               | 20/minute                                               | Per user or API key  |
| `PUT /api/uploads/_content` (signed upload sink)                  | 60/minute                                               | Per IP               |
| `POST /api/auth/bootstrap/redeem`                                 | 5/minute                                                | Per IP               |
| `POST /api/models/test` · `/api/model-provider-credentials/test`  | 5/minute                                                | Per user or API key  |
| `GET /api/runs/{id}/transcript` · `GET /api/files/{id}/content`   | 120/minute                                              | Per user or API key  |
| `GET /api/runs/{id}/progress`                                     | 120/minute                                              | Per user or API key  |

The two limits in parentheses are the schema defaults; both are operator-tunable through the `INLINE_RUN_LIMITS` / `PLATFORM_RUN_LIMITS` JSON env vars (`apps/api/src/services/run-limits.ts`).

Package **creation** — `POST /api/packages/{agents|skills|integrations}`, the JSON-body editor path — carries no `rateLimit`. It is gated by `requirePermission(<type>, "write")` only. The rate-limited write paths are the three import routes above, which accept an arbitrary caller-supplied archive.

### Run timeout

Every run has a timeout. The runner enforces it from the moment its loop starts. Past the timeout plus a boot grace, the platform's safety net aborts the loop (`apps/api/src/services/run-launcher/in-process.ts`), and the loop's end stops the run's sandbox.

### Graceful shutdown

On SIGTERM/SIGINT, the platform (`apps/api/src/lib/shutdown.ts`):

1. Refuses new mutating requests (`503 shutting_down`), except on the run-scoped surfaces a hosted loop or a sandbox still needs
2. Closes the run gate and stops the cron scheduler
3. Waits up to 30 seconds for in-flight runs to complete
4. Finalises every run it still hosts or queues as `failed`, with an error asking to retry, and stops their sandboxes (`finalizeHostedRunsOnStop`, 10 s cap)

### Run cancellation

Running runs can be cancelled via API (`POST /api/runs/{id}/cancel`, `runs:cancel`). A run the caller may not read is a `404`. The platform aborts the run, waits (bounded) for its workload to stop, then finalises it as `cancelled` (`stopAndFinalize`, `apps/api/src/services/run-cancel.ts`).

### Structured logging

All backend operations use structured JSON logging (`lib/logger.ts`). Credential access events are logged with ids and counts, **never with credential values**.

### Response size limits

An `api_call` response past the credential proxy's size limit is cut, the result saying so, and a text result over the inline cap, or for which the model's context has no room, is kept out of the model's context: the agent receives it as a file of its workspace, or, without a workspace, as a link it reads by range (`docs/architecture/SIDECAR.md`).

Through the MCP server, an external client's `api_call` body is cut at 32 KiB by default and one result carries at most 256 KiB; a loop of the platform process (a chat turn, a run that acts in Appstrate), recognised by the bearer the platform mints for it and never by a value a client sends, has larger bounds of its own (`apps/api/src/modules/mcp/result-bounds.ts`). A result the platform cut says what it left out, also under `_meta["dev.appstrate/result-note"]`.

### Error message sanitization

A refused `api_call` names the declared `authorized_uris` entries, never a rendered one, which may hold a secret, and a redirect host carrying a substituted credential is redacted (`redactCredentialHost`, `packages/afps-runtime/src/resolvers/api-call-engine.ts`).

---

## Industry Standards Compliance

### NIST SP 800-190 — Application Container Security Guide

| Recommendation             | Appstrate Implementation                            |
| -------------------------- | --------------------------------------------------- |
| Run containers as non-root | `USER runner` / `USER nobody` in Dockerfiles        |
| Set resource limits        | Memory and process limits on all sandbox containers |
| Segment container networks | Per-run internal network, runner egress via sidecar |
| Use immutable containers   | Ephemeral containers destroyed after each run       |
| Minimize container images  | Alpine bases, production-only dependencies          |

### NIST SP 800-207 — Zero Trust Architecture

| Tenet                                                 | Appstrate Implementation                                      |
| ----------------------------------------------------- | ------------------------------------------------------------- |
| All data sources and computing services are resources | Each service connection is a discrete, authenticated resource |
| All communication is secured regardless of location   | Run tokens validated per-request, even on internal APIs       |
| Access is granted on a per-session basis              | Run tokens expire when run completes                          |
| Access is determined by dynamic policy                | `authorized_uris` checked at runtime, on every redirect hop   |
| Enterprise monitors and measures integrity            | Structured logging of all credential access events            |

### NIST SP 800-207A — Zero Trust for Cloud-Native Applications

| Recommendation                             | Appstrate Implementation                             |
| ------------------------------------------ | ---------------------------------------------------- |
| Use sidecar proxies for policy enforcement | Credential sidecar proxy with URL authorization      |
| Short-lived, scoped credentials            | Run tokens valid only during `running` state         |
| Identity-tier policies                     | Service access scoped to agent manifest declarations |
| Network-tier policies                      | Per-run isolated bridge networks                     |

### NIST SP 800-53 Rev 5 — Security Controls

| Control                                     | Implementation                                                                                                                |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| **AC-3** Access Enforcement                 | Application-level org-scoped queries, cookie session auth, org membership verification                                        |
| **AC-4** Information Flow Enforcement       | Network isolation, sidecar proxy, credential brokering                                                                        |
| **AC-6** Least Privilege                    | Agent has zero credentials, scoped URL authorization, permission guards                                                       |
| **AU-3** Content of Audit Records           | Structured JSON logging with run context                                                                                      |
| **SC-7** Boundary Protection                | Internal per-run network, no host access for runners                                                                          |
| **SC-28** Protection of Information at Rest | Credentials encrypted via AES-256-GCM in PostgreSQL (versioned `v1:<kid>:<base64>` envelope + multi-key keyring for rotation) |

### CIS Docker Benchmark v1.8.0

| Section                 | Status    | Notes                                                     |
| ----------------------- | --------- | --------------------------------------------------------- |
| 4.1 Non-root user       | Compliant | `USER runner` / `USER nobody`                             |
| 5.10 Memory limits      | Compliant | Run size or 256 MB per runner, 256 MB sidecar             |
| 5.11 CPU limits         | Compliant | Run size for the sized runner, 1 vCPU sidecar             |
| 5.13 Container labeling | Compliant | `appstrate.run`, `appstrate.adapter`, `appstrate.managed` |
| 5.15 Host network mode  | Compliant | Custom bridge networks, no `--network host`               |

### OWASP Top 10 for LLM Applications (2025)

| Risk                                         | Mitigation                                                                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **LLM01 — Prompt Injection**                 | Credentials never in agent context. Even under full prompt injection, the agent cannot exfiltrate secrets it does not possess. |
| **LLM02 — Sensitive Information Disclosure** | No credential in the environment of the model's commands or in error messages, response truncation.                            |
| **LLM05 — Improper Output Handling**         | Native LLM schema enforcement via tool parameter injection + AJV post-validation against output schema.                        |
| **LLM06 — Excessive Agency**                 | URL authorization limits API surface. An agent cannot reach an integration it does not declare.                                |

### OWASP API Security Top 10 (2023)

| Risk                                           | Mitigation                                                                           |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| **API1 — BOLA**                                | Run tokens scoped to single run. Org-scoped queries enforce data isolation.          |
| **API2 — Broken Authentication**               | Multi-layer auth: cookie sessions + org membership + permission guards + run tokens. |
| **API5 — Broken Function Level Authorization** | Permission guards on privileged operations. Org-scoped queries at application level. |
| **API8 — Security Misconfiguration**           | `authorized_uris` URL restriction. Input validation on all external boundaries.      |

---

## Academic Research Alignment

Recent research (2024-2025) on AI agent security validates Appstrate's architecture:

### "Security of AI Agents" (He, Wang et al., 2024)

> _"With appropriate sandbox configurations, agents successfully defended against all LLM-generated attacks."_

This paper demonstrates that alignment training alone is insufficient to secure AI agents, and that **sandbox-based access control on local resources is necessary**. Appstrate runs the model's commands in a network-isolated sandbox that holds no credential, which implements this recommendation.

**Reference:** arXiv:2406.08689

### "Securing AI Agent Execution" (Buhler, Biagiola et al., 2025)

Introduces **AgentBound**, the first access control framework for MCP servers. Combines a declarative policy mechanism (AgentManifest) with a sandbox enforcement engine (AgentBox). Appstrate's agent manifest (`dependencies.integrations` + `integrations_configuration`, with `authorized_uris` declared per integration auth) is architecturally analogous to AgentManifest — a declarative specification of what the agent is allowed to access.

**Reference:** arXiv:2510.21236

### "Fault-Tolerant Sandboxing for AI Coding Agents" (2025)

Presents a policy-based interception layer for autonomous coding agents, achieving **100% interception rate for high-risk commands** with only 14.5% performance overhead. Appstrate's credential proxy and the sidecar's egress listeners function as a similar interception layer — every outbound call of a run passes through one of them, enabling policy enforcement (URL authorization) and credential injection.

**Reference:** arXiv:2512.12806

### "CELLMATE: Sandboxing Browser AI Agents" (Meng et al., UC San Diego, 2024)

Documents real exploits against production AI agents (Perplexity's Comet, OpenAI's Operator) involving **credential and session leakage**. Identifies the "lethal trifecta" of _ambient privilege + untrusted input + tool access_. Appstrate eliminates ambient privilege by ensuring credentials never enter the model's context nor the sandbox where its commands run.

**Reference:** arXiv:2512.12594

### "Agentic AI Security: Threats, Defenses, Evaluation" (2025)

Comprehensive survey covering execution isolation architectures and real-world exploits (EchoLeak CVE-2025-32711 against Microsoft Copilot, credential stuffing via OpenAI's Operator). Concludes that **"airtight sandboxing is indispensable"** for agentic AI systems. References the necessity of defense-in-depth with multiple isolation layers.

**Reference:** arXiv:2510.23883

### "From Prompt Injections to Protocol Exploits" (ScienceDirect, 2025)

Unified end-to-end threat model cataloging 30+ attack techniques including tool poisoning and MCP-specific exploits. Validates the need for credential isolation at the infrastructure level rather than relying on prompt-level defenses.

### "Design Patterns to Secure LLM Agents In Action" (ReverseC Labs, 2025)

Documents two patterns directly implemented by Appstrate:

1. **Action Sandboxing** — executing tools in containers with minimal permissions
2. **Permission Boundaries** — ensuring agent permissions never exceed the scope of the current task

---

## References

### Standards & Frameworks

| Document                                                    | Identifier                                                                                                       |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| NIST SP 800-53 Rev 5 — Security and Privacy Controls        | [csrc.nist.gov/pubs/sp/800/53/r5](https://csrc.nist.gov/pubs/sp/800/53/r5/upd1/final)                            |
| NIST SP 800-190 — Application Container Security Guide      | [csrc.nist.gov/pubs/sp/800/190](https://csrc.nist.gov/pubs/sp/800/190/final)                                     |
| NIST SP 800-207 — Zero Trust Architecture                   | [csrc.nist.gov/pubs/sp/800/207](https://csrc.nist.gov/pubs/sp/800/207/final)                                     |
| NIST SP 800-207A — Zero Trust for Cloud-Native Applications | [csrc.nist.gov/pubs/sp/800/207/a](https://csrc.nist.gov/pubs/sp/800/207/a/final)                                 |
| CIS Docker Benchmark v1.8.0                                 | [cisecurity.org/benchmark/docker](https://www.cisecurity.org/benchmark/docker)                                   |
| OWASP Top 10 for LLM Applications 2025                      | [genai.owasp.org](https://genai.owasp.org/resource/owasp-top-10-for-llm-applications-2025/)                      |
| OWASP API Security Top 10 (2023)                            | [owasp.org/API-Security](https://owasp.org/API-Security/editions/2023/en/0x11-t10/)                              |
| OWASP Secrets Management Cheat Sheet                        | [cheatsheetseries.owasp.org](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html) |
| OWASP Kubernetes Top 10 — K08 Secrets Management            | [owasp.org](https://owasp.org/www-project-kubernetes-top-ten/2022/en/src/K08-secrets-management)                 |

### Industry Projects

| Project                                                                      | Role in Appstrate's architecture                                                      |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [Envoy Proxy](https://www.envoyproxy.io/) (CNCF Graduated)                   | Origin of the sidecar proxy pattern for credential injection                          |
| [Istio](https://istio.io/latest/docs/concepts/security/)                     | Service mesh demonstrating transparent mTLS via sidecar without application awareness |
| [SPIFFE/SPIRE](https://spiffe.io/) (CNCF)                                    | Workload identity standard; credential delivery via SDS API without env var exposure  |
| [Docker Bench for Security](https://github.com/docker/docker-bench-security) | Automated CIS Docker Benchmark compliance testing                                     |

### Academic Papers

| Paper                                                    | Year | Identifier                                                                           |
| -------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------ |
| Security of AI Agents (He, Wang et al.)                  | 2024 | [arXiv:2406.08689](https://arxiv.org/abs/2406.08689)                                 |
| Securing AI Agent Execution — AgentBound (Buhler et al.) | 2025 | [arXiv:2510.21236](https://arxiv.org/abs/2510.21236)                                 |
| Fault-Tolerant Sandboxing for AI Coding Agents           | 2025 | [arXiv:2512.12806](https://arxiv.org/abs/2512.12806)                                 |
| CELLMATE: Sandboxing Browser AI Agents (Meng et al.)     | 2024 | [arXiv:2512.12594](https://arxiv.org/abs/2512.12594)                                 |
| Agentic AI Security: Threats, Defenses, Evaluation       | 2025 | [arXiv:2510.23883](https://arxiv.org/abs/2510.23883)                                 |
| From Prompt Injections to Protocol Exploits              | 2025 | [ScienceDirect](https://www.sciencedirect.com/science/article/pii/S2405959525001997) |
