# Writing an integration with `connect`

How an AFPS integration author declares **credential acquisition and delivery** in
`manifest.auths.{key}`. A single declarative substrate covers every shape — the platform
selects a strategy purely from the manifest. This guide maps each declaration to the
strategy it selects, shows the minimal manifest for each, and covers the surrounding
v2 model (sources, delivery vocabulary, per-tool policy, scope catalog).

> Spec: [the AFPS specification](https://github.com/afps-spec/afps-spec/blob/main/spec.md) §3.5 + §7.1–§7.12.
> Canonical examples: [`afps-spec/examples/integration-oauth2`](https://github.com/afps-spec/afps-spec/blob/main/examples/integration-oauth2/manifest.json),
> [`integration-apikey`](https://github.com/afps-spec/afps-spec/blob/main/examples/integration-apikey/manifest.json),
> [`integration-basic`](https://github.com/afps-spec/afps-spec/blob/main/examples/integration-basic/manifest.json).
> Schema reference: `@afps-spec/schema` (`integrationManifestSchema`, `connectSchema`,
> `deliverySchema`, `authMethod`).
> Platform source of truth: `apps/api/src/services/connect/registry.ts` (`resolveStrategy`).

All manifest field names below are **snake_case** — the AFPS wire convention.
All value templates use the Arazzo runtime-expression grammar `{$credential.<field>}`.
A `connect` block's outputs are the connection's credential fields, so they are
referenced as `{$credential.<name>}` too. An integration that declares connection
variables also references them as `{$variable.<name>}` ([Connection variables](#connection-variables-variables)).

```jsonc
{
  "$schema": "https://schemas.afps.dev/v0/integration.schema.json",
  "schema_version": "0.3",
  "type": "integration",
  // …
}
```

## Strategy selection at a glance

| `auth.type` | `connect` | `connect.tool` `run_at` | Strategy     | Flow                                                |
| ----------- | --------- | ----------------------- | ------------ | --------------------------------------------------- |
| `oauth2`    | —         | —                       | OAuth2       | OAuth 2.0 + PKCE, discovery + auto-refresh          |
| `oauth2`    | `login`   | —                       | OAuth2       | first token from a submitted grant, auto-refresh    |
| `api_key`   | —         | —                       | Fields       | paste-the-bag (user submits the credential)         |
| `basic`     | —         | —                       | Fields       | paste-the-bag (username + password)                 |
| `mtls`      | —         | —                       | Fields       | paste-the-bag (client cert + key, mounted as files) |
| `custom`    | _absent_  | —                       | Fields       | paste-the-bag, free-form `credentials.schema`       |
| `custom`    | `login`   | —                       | Login        | one declarative HTTP login request                  |
| `custom`    | `tool`    | `run-start`             | LoginSecret  | store the secret, mint the session at each run      |
| `custom`    | `tool`    | `link`                  | Orchestrated | run the login tool once in an ephemeral connect-run |

AFPS auth `type` is one of `oauth2 | api_key | basic | mtls | custom`. The 1.x
`oauth1` type is **removed** — no working connect path, no signing layer was ever
implemented. Model OAuth1 services as `custom` plus an orchestrated `connect.tool` if
needed.

---

## `source` — the capability surface

Every integration declares `source.kind` to tell the platform how the upstream is
reached. The authentication layer (`auths`) is applied on top, regardless of source.

| `source.kind` | Sub-object                                                                   | When to use                                                                                   |
| ------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `local`       | `source.server: { type, entry_point, mcp_config, tools? }` — declared inline | Local stdio MCP server (Node, Python, binary) shipped inside the integration archive          |
| `remote`      | `source.remote: { url, transport: "streamable-http" }`                       | Hosted MCP endpoint (Google MCP, Anthropic-hosted MCPs, Composio, Linear, …)                  |
| `none`        | _(no sub-object)_                                                            | Serverless integration — no MCP server; reaches upstream via the `api_call` vendor capability |

```jsonc
// local — the server is declared inline; its payload (server/index.ts, …) ships in the integration archive
"source": {
  "kind": "local",
  "server": {
    "type": "node",
    "entry_point": "server/index.ts",
    "mcp_config": { "command": "node", "args": ["server/index.ts"], "env": { "LOG_LEVEL": "info" } },
    "tools": [{ "name": "list_messages", "description": "List recent messages" }]
  }
}

// remote — hosted MCP endpoint
"source": { "kind": "remote", "remote": { "url": "https://gmailmcp.googleapis.com/mcp/v1", "transport": "streamable-http" } }

// remote — one endpoint per connection (self-hosted instance): see "Connection variables"
"source": { "kind": "remote", "remote": { "url": "{$variable.base_url}/api/v4/mcp", "transport": "streamable-http" } }

// none — serverless: no MCP server
"source": { "kind": "none" }
```

### Enabling `api_call`

`api_call` is an Appstrate vendor capability **orthogonal** to `source.kind` — any
integration (`local`, `remote`, or `none`) can expose it by opting `auths` entries into
the `_meta["dev.appstrate/api"]` extension. Each opted-in auth key (must exist in the
top-level `auths`) yields one `api_call` tool; a single opted-in auth → `api_call`,
multiple → `api_call__<authToken>`. Keys up to 17 characters remain verbatim;
longer AFPS-valid keys use a stable bounded token so the final MCP name stays valid.
The raw long-key spelling is **not** accepted — the alias layer that once
carried it is gone, and a manifest using it resolves no `api_call` surface.
When this extension declares a synthetic name, that name is reserved and takes
precedence over a same-named native MCP tool. A native tool literally named
`api_call__<authKey>` is therefore not swallowed by the synthetic surface:
it collides with nothing and stays in the catalog. Without the extension, native
tools named `api_call` or `api_upload` remain ordinary tools.

```jsonc
"_meta": {
  "dev.appstrate/api": {
    "auths": {
      "primary": { "upload_protocols": ["google-resumable", "tus"] }
    }
  }
}
```

`upload_protocols` is an optional per-auth **open** array of strings (reserved values:
`google-resumable`, `s3-multipart`, `tus`, `ms-resumable`). Producers MAY emit other
identifiers (prefer reverse-DNS qualified strings such as
`com.example/proprietary-resumable`); consumers MUST preserve unknown values.

Declaring it also adds an `api_upload` companion tool to the integration's
`tool_catalog` (`api_upload__<authToken>` in the multi-auth case) — a chunked/resumable
uploader for workspace files, orchestrated agent-side and dispatched through the
sibling `api_call` tool. Agents get the pair from either name: selecting `api_call`
grants `api_upload` and vice-versa. Hide the companion with
`hidden_tools: ["api_upload"]` if the API's upload surface shouldn't be agent-facing.
Hiding `api_call` also hides its dependent upload companion; an upload without that
sibling is never advertised as callable.

---

## `delivery` — where the credential is injected

Every auth method MUST declare a `delivery` block (§7.6). Three injection modes are
defined; an auth method MUST NOT mix `http` with `env` / `files`.

| Mode    | Vocabulary                                                          | Maps to                                                  | Use when                                                                                                                                                                                                 |
| ------- | ------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `http`  | `{ in, name, prefix?, value, encoding?, allow_server_override? }`   | OpenAPI Security Scheme location + AFPS `value` template | The platform injects the secret, in a header or a query parameter: on `api_call` and remote MCP requests, and through the sidecar's MITM proxy for a local server, which never sees it                   |
| `env`   | Map of `ENV_NAME → { value, sensitive? }`                           | Kubernetes-style env                                     | `source.kind: "local"` — the MCP server reads the credential from its own env. With `source.kind: "none"`, declares a key the call places itself ([path or body](#a-key-in-the-url-path-or-in-the-body)) |
| `files` | Map of `<path> → { value, mode? }` (octal string, default `"0400"`) | Kubernetes-style file mount                              | Tooling that reads a cert / key from disk (`mtls`, gcloud service-account JSON, …)                                                                                                                       |

Value templates use the Arazzo runtime-expression grammar embedded as `{$expr}` —
e.g. `{$credential.access_token}`, or `{$variable.<name>}` for a declared
[connection variable](#connection-variables-variables) (on an `oauth2` or `connect` auth,
only one the [origin rule](#authorized_uris-and-delivery-the-origin-rule) allows). Any other `{$…}` expression
(`{$outputs.token}`, an undeclared variable, …) is refused when the manifest is saved or
imported, since the platform does not evaluate it.

```jsonc
// http — Bearer (OAuth2 / API key)
"delivery": {
  "http": {
    "in": "header",
    "name": "Authorization",
    "prefix": "Bearer ",
    "value": "{$credential.access_token}"
  }
}

// http — query parameter, for an API that reads its key nowhere else
"delivery": {
  "http": {
    "in": "query",
    "name": "api_key",
    "value": "{$credential.api_key}"
  }
}

// http — HTTP Basic vendor pattern (rendered then base64-encoded)
"delivery": {
  "http": {
    "in": "header",
    "name": "Authorization",
    "prefix": "Basic ",
    "value": "{$credential.username}:{$credential.password}",
    "encoding": "base64"
  }
}

// env — MCP server reads the secret from $GMAIL_TOKEN
"delivery": {
  "env": {
    "GMAIL_TOKEN": {
      "value": "{$credential.access_token}",
      "sensitive": true
    }
  }
}

// files — mount a PEM blob at a fixed path
"delivery": {
  "files": {
    "/run/creds/client.crt": { "value": "{$credential.client_cert}", "mode": "0444" },
    "/run/creds/client.key": { "value": "{$credential.client_key}", "mode": "0400" }
  }
}
```

`allow_server_override` (default `false`) governs whether the caller (the source server, or
the agent through `api_call`) may override the injected header or query parameter. Keep it
`false` unless you have a reason — defence in depth against an integration that accidentally
pre-empts the injection.

### `delivery.http.in` — header or query parameter

| `in`     | Accepted on                            | Notes                                                                                            |
| -------- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `header` | `api_key`, `oauth2`, `basic`, `custom` | The choice whenever the API accepts it: servers and proxies write query strings in their logs    |
| `query`  | `api_key`, `custom`                    | Refused on `oauth2` (RFC 9700 §4.3.2) and on `basic` (RFC 7617, a header scheme)                 |
| `cookie` | none                                   | A cookie is a request header: write `in: "header"`, `name: "Cookie"`, `prefix: "<cookie name>="` |

An `mtls` auth takes no `delivery.http` at all.

With `in: "query"`:

- The parameter is written on the request as it leaves, after every URL check: `authorized_uris`
  is matched against the URL as the caller wrote it, so an exact entry
  (`https://api.example.com/v1/items`) works when the caller leaves the parameter out. The rules
  that bind a header credential bind it too: bounded hosts, no plain `http://`, the refresh and
  reconnection on a `401`, and no credential on a hop to an origin the allowlist does not name.
- A parameter the caller wrote under the same name (decoded, case-sensitive) is replaced, unless
  `allow_server_override` is `true`. The other parameters keep their bytes and their order.
- `prefix` and `encoding: "base64"` apply as for a header, then the value is percent-encoded.
- Errors, logs, events and the call journal never carry the value. In any response header, a
  repeated `name=value` pair reads `name=REDACTED`. A caller may follow such a URL as is: the
  value `REDACTED` is replaced by the key, whatever `allow_server_override` says.
- **A response body is not rewritten.** An API that repeats the request URL in its body (a
  "next page" link) shows the key to the caller.

### A key in the URL path or in the body

`delivery.http` has no such placement: the call places the key. Declare the credential under
`delivery.env`, on a `source.kind: "none"` integration that exposes `api_call`. No server receives
the variable; the block declares the credential without having the platform inject it.

```jsonc
"authorized_uris": ["https://push.example.com/**"],
"delivery": {
  "env": {
    "PUSH_DEVICE_KEY": { "value": "{$credential.device_key}", "sensitive": true }
  }
}
```

The agent writes `{{device_key}}` in the `api_call` target
(`https://push.example.com/{{device_key}}/send`), or in the body with substitution turned on:
`substitute_body` in the chat and over MCP, `substituteBody` in a run. Name the field in
`INTEGRATION.md`: a run does not list the fields of a credential. Such a call must match
`authorized_uris` even when the auth sets `allow_all_uris`, and a redirect that leaves the list is
refused. `integration-telegram` and `integration-webhooks` in `scripts/system-packages/` are the
reference manifests.

---

## 1. OAuth 2.0 (`oauth2`)

For IdPs that support the authorization-code + PKCE flow. AFPS is
**discovery-first**: when `issuer` is present, the consumer probes the three
well-known locations (RFC 8414, OIDC path-insertion, OIDC path-append) and validates
that the returned `issuer` member matches before using any discovered endpoint.
Discovery is best-effort enrichment — every discovered field MUST be overridable, and
a fully-manual configuration MUST be supported.

```jsonc
"auths": {
  "oauth": {
    "type": "oauth2",
    "issuer": "https://accounts.example.com",            // enables RFC 8414 discovery
    "authorization_endpoint": "https://accounts.example.com/oauth/authorize",
    "token_endpoint": "https://accounts.example.com/oauth/token",
    "userinfo_endpoint": "https://accounts.example.com/oauth/userinfo",
    "token_endpoint_auth_method": "client_secret_basic", // default per RFC 8414 §2
    "code_challenge_methods_supported": ["S256"],
    "resource": "https://api.example.com",               // RFC 8707 — NOT 'audience'
    "authorization_params": { "access_type": "offline", "prompt": "consent" },
    "required_scopes": ["read"],
    "scope_catalog": [
      { "value": "read",  "label": "Read access" },
      { "value": "write", "label": "Write access" },
      { "value": "admin", "label": "Admin access", "implies": ["read", "write"] }
    ],
    "identity_claims": { "email": "$.email", "user_id": "$.sub" },
    "required_identity_claims": ["email"],
    "callback_url_hint": "Set the authorized redirect URI to: {{callback_url}}",
    "authorized_uris": ["https://api.example.com/**"],
    "delivery": {
      "http": {
        "in": "header",
        "name": "Authorization",
        "prefix": "Bearer ",
        "value": "{$credential.access_token}"
      }
    }
  }
}
```

To have the provider ask which account to use, declare the parameter that does it under `_meta["dev.appstrate/oauth"].new_connection_params` of the auth, for example `{ "prompt": "select_account" }` (OpenID Connect; Google and Microsoft honour it). These parameters are sent on a new connection only, never on a reconnect of an existing one, and never replace a parameter the platform sets. The platform sends no `prompt` of its own: some authorization servers refuse a value they do not know. A `prompt` also declared in `authorization_params` is sent with it (`consent select_account`), except `none`, which is sent as written.

Token refresh is automatic (proactive near expiry + on a mid-run `401`). Nothing else
to wire. Field names map verbatim to RFC 8414 / OIDC Discovery so a value from a
provider's `.well-known/openid-configuration` can be copy-pasted.

> Note: the field is `resource` (RFC 8707 — the protected-resource indicator), **not**
> `audience`. Send it for forward compatibility even when the AS is known to ignore
> it; the resource server validates the token audience independently.

### First token by `connect.login`

For a provider whose sign-in no redirect flow can drive (a mobile-app SSO), the user
obtains a grant outside Appstrate — typically a refresh token — and submits it. The auth
declares `connect.login` as a token request to its own `token_endpoint` (AFPS §7.7, _On
an `oauth2` auth method_):

```jsonc
"oauth": {
  "type": "oauth2",
  "token_endpoint": "https://idp.example.com/oauth/token",
  "token_endpoint_auth_method": "none",
  "userinfo_endpoint": "https://idp.example.com/userinfo",
  "credentials": {
    "schema": {
      "type": "object",
      "properties": { "refresh_token": { "type": "string", "title": "Refresh token" } },
      "required": ["refresh_token"]
    }
  },
  "connect": {
    "login": {
      "request": {
        "method": "POST",
        "url": "https://idp.example.com/oauth/token",
        "content_type": "application/x-www-form-urlencoded",
        "body": "grant_type=refresh_token&refresh_token={{refresh_token}}"
      }
    }
  },
  "authorized_uris": ["https://api.example.com/**"],
  "delivery": { "http": { "in": "header", "name": "Authorization", "prefix": "Bearer ", "value": "{$credential.access_token}" } }
}
```

- The request is a `POST` of `application/x-www-form-urlencoded` to exactly
  `token_endpoint`, without `headers`; its `body` holds only the grant parameters
  (`grant_type` and its own). `authorization_endpoint` and `issuer` are not required.
  When an `issuer` is declared, its metadata is read before anything is sent: a
  `token_endpoint` it contradicts is a `400 invalid_request` (the client is presented
  only to its issuer's own token endpoint), and metadata that cannot be read a
  `502 login_upstream_unavailable`.
- The platform adds the client authentication itself, with the auth's default client —
  the one later refreshes use: a Basic header for `client_secret_basic`, `client_id` and
  `client_secret` in the body for `client_secret_post`, `client_id` alone for a public
  client (`none`). Another method (`private_key_jwt`, `client_secret_jwt`,
  `tls_client_auth`, …) is refused with a `409 connection_not_ready` before anything is
  sent. The body never carries `client_id`, `client_secret`, `client_assertion*` or
  `resource`.
- No `outputs`, `success_criteria`, `expires_in_output` or `identity_outputs`: the answer
  is read as a token response, which must carry `token_type` `Bearer` (any case; absent
  or another type is a `502 login_upstream_unavailable`). Identity comes from
  `identity_claims` over the token response and `userinfo_endpoint` — never an
  `id_token`, which the platform does not validate on this path (OIDC Core §3.1.3.7).
  A response without `scope` is granted the grant's `scope` parameter, if any. A
  `refresh_token` grant answered without `refresh_token` keeps the one it presented,
  whatever the field it was typed in.
- No `scope_catalog`, no templated `issuer`, no `remote` source.

The user submits the fields through the hosted form or `connect/fields`;
`connect/oauth2` refuses the auth. Nothing is stored unless the token request succeeds:
a grant the server refuses is a `400 login_rejected`, a refused OAuth client a
`502 oauth_client_rejected`. Once the token request may have redeemed the grant (a
timeout, a 5xx, an unusable 2xx, or a failure after a successful request), the problem
carries `grant_may_be_redeemed: true` and the hosted form says the grant may need
replacing. A hosted form submits its grant once: a second submission is a `404`, unless
the first was refused before the grant left the platform (an invalid field, no usable
client, an issuer or egress refusal), in which case it can be fixed and submitted again.
Once connected, it is an ordinary `oauth2` connection.
Reference package: `@appstrate/garmin-connect`.

### `identity_claims` — naming the connected account

`identity_claims` maps AFPS keys onto accessors into the identity payload. The
platform reads it to derive an **account key**, the value that distinguishes two
accounts of the same provider. Resolution, in order:

1. the `account_id` key of your `identity_claims` map (keys are snake_case:
   creating, saving, publishing or importing a manifest that declares any
   other key — `accountId`, `avatarUrl` — is refused);
2. a top-level `email` or `account_email` in the payload;
3. a top-level `sub`;
4. the literal `"default"`.

Only the first two are readable, so only they name a new connection. An opaque
`sub` still keys the account, but the connection is labelled `Connexion 1`,
`Connexion 2`, … Landing on `"default"` is not an error and nothing is logged:
the connection is labelled the same way and every connection on that provider
shares one account key, so a member holding two accounts cannot tell them
apart. **Declare `account_id` explicitly.** Choose the most human-readable
value that is _unique per account_ — email, else a unique handle, else an opaque
id. A display name that two accounts can share is the wrong choice even though
it reads better.

Accessors are JSONPaths in the single-value RFC 9535 subset the login engine's
selectors use too (`@appstrate/afps-shared/jsonpath`): `$`, `.name`,
`['name']` / `["name"]`, and array indices `[0]` / `[-1]` — a provider that
answers with a single-element list is read as `$.data[0].primaryEmail`.
Filters, slices, wildcards, recursive descent, a `.name` starting with a digit
and a bare name without the `$` are refused when the manifest is imported. A valid path that matches nothing leaves that claim out and falls
through to the chain above — so a typo degrades silently. `apps/api/test/unit/services/system-package-identity-claims.test.ts`
pins every shipped mapping against a payload taken from the provider's docs for
exactly that reason.

`required_identity_claims` lists the claims a connection must have, by their name in
the payload. The connect is refused (400 `identity_claims_missing`, nothing stored) when
one is empty or absent both at the top level of the payload and among the mapped keys.
Every mode that resolves an identity is held to it: OAuth, `connect.login`, a
`connect.tool` run at `link`, and typed fields, whose payload is the submitted fields. A
`connect.tool` with `run_at: "run-start"` resolves none, so the field has no effect there.

The payload is assembled from three layers, earlier layers winning:

1. the token response body;
2. `id_token` claims, when the provider returns one (requesting the `openid`
   scope is often enough — no extra request is made);
3. the body of a `GET` on `userinfo_endpoint`.

Layer 3 is a plain `GET` with `Authorization: Bearer <access_token>` and
`Accept: application/json`. It sends no other header, no request body and no
other method, and it ignores the auth's `delivery` block. A provider whose
identity endpoint needs a `POST` (Dropbox, Slack's `auth.test`), a custom header
(Notion's `Notion-Version`), a non-`Bearer` prefix (Mailchimp's `OAuth`,
Zoho's `Zoho-oauthtoken`) or GraphQL (Linear, monday.com) therefore cannot be
served by layer 3 — declare no `userinfo_endpoint` for those and rely on layers
1–2, or accept `"default"`. A failing userinfo call is best-effort: it warns
server-side and falls through, it never fails the connection.

### `scope_catalog` + `implies`

`scope_catalog` is the AFPS-authoritative scope list — `scopes_supported` from RFC 8414
is RECOMMENDED-only and frequently incomplete. Each entry: `{ value, label, description?, implies? }`.

`implies` is a directed graph: granting a "broader" scope automatically satisfies any
"narrower" scope requirement. Example:

```jsonc
"scope_catalog": [
  { "value": "read",  "label": "Read access" },
  { "value": "admin", "label": "Admin access", "implies": ["read"] }
]
```

An agent that declares `dependencies.integrations["@me/svc"].scopes: ["read"]` and a
connection granted only `["admin"]` is treated as satisfying the requirement — `admin`
implies `read`. Useful when an IdP exposes umbrella scopes that subsume finer ones.

The scopes of a connection are the auth's `required_scopes` ∪ the scopes of the
selected tools (`tools_policy[t].required_scopes[authKey]`, `api_call` included)
∪ the agent's own `scopes`. The selection counts however it is written: a list,
the `default_tools` an agent inherits, or `tools: "*"` (every `tools_policy`
entry). A new connection whose kickoff sends no `scopes` gets `required_scopes` ∪ the
scopes of the integration's `default_tools`; a reconnect keeps what the
connection already holds. A tool blocked in the space or by the organization counts for
none of these. An existing connection is never widened on its own when an agent asks for
more: the run answers `insufficient_scopes`, and its `remedy` says what can be done. The
owner of a connection with a verifiable account upgrades it or creates a new one
(`upgrade_or_new`); otherwise a new connection is needed (`new_connection`). A pinned or
enforced connection is for an administrator to rebind (`rebind_by_admin`), a schedule's
choice for its owner (`rebind_by_schedule_owner`).

### Least privilege with connections

An integration (Gmail, GitHub, …) is the generic connector. A **connection**
is one consent to it: one account, with its own granted scopes. An integration
holds as many connections as you need.

- Every connection of an auth gets its `required_scopes`: the identity and
  refresh baseline. The scopes of the selected tools and the agent's `scopes`
  widen it.
- Manifest authors: keep `required_scopes` to identity (`openid`, `email`) and
  refresh (`offline_access`) scopes, because every connection requests it.
  Declare capability scopes in `scope_catalog` and on the tools that need them
  (`tools_policy.<tool>.required_scopes.<authKey>`, and
  `tools_policy.api_call.required_scopes.<authKey>` for `api_call`; a multi-auth
  integration names the tool `api_call__<authKey>`), and let the agents that
  need them select those tools.
- An agent declares what it needs, through the tools it selects or
  `integrations_configuration.<id>.scopes`. Pick a connection whose granted
  scopes cover them, or create one with exactly those scopes.
- Upgrading a connection widens every agent that uses it. To give one agent
  more rights, create a new connection for it instead of upgrading a shared
  one.
- Never duplicate an integration to vary its scopes: create another connection
  of the same integration.

---

## 2. Paste-the-bag (`api_key` / `basic` / `mtls` / bare `custom`)

The user submits the credential through the dashboard fields modal. The auth method
declares the shape via `credentials.schema` — a self-contained JSON Schema 2020-12
document (local-fragment `$ref` only, no external `$ref`).

### `api_key`

```jsonc
"auths": {
  "token": {
    "type": "api_key",
    "credentials": {
      "schema": {
        "type": "object",
        "required": ["api_key"],
        "properties": {
          "api_key": { "type": "string", "writeOnly": true, "description": "Service API key" }
        }
      }
    },
    "delivery": {
      "http": {
        "in": "header",
        "name": "Authorization",
        "prefix": "Bearer ",
        "value": "{$credential.api_key}"
      }
    },
    "authorized_uris": ["https://api.example.com/**"]
  }
}
```

### `basic`

```jsonc
"auths": {
  "basic": {
    "type": "basic",
    "credentials": {
      "schema": {
        "type": "object",
        "required": ["username", "password"],
        "properties": {
          "username": { "type": "string" },
          "password": { "type": "string", "writeOnly": true }
        }
      }
    },
    "delivery": {
      "http": {
        "in": "header",
        "name": "Authorization",
        "prefix": "Basic ",
        "value": "{$credential.username}:{$credential.password}",
        "encoding": "base64"
      }
    },
    "authorized_uris": ["https://api.internal.example.com/**"]
  }
}
```

### `mtls`

Mutual TLS — the user supplies the client certificate and private key (PEM), and
they are mounted as files at a well-known path the HTTP client loads.

```jsonc
"auths": {
  "mtls": {
    "type": "mtls",
    "credentials": {
      "schema": {
        "type": "object",
        "required": ["client_cert", "client_key"],
        "properties": {
          "client_cert": { "type": "string", "description": "Client certificate (PEM)" },
          "client_key":  { "type": "string", "description": "Client private key (PEM)" },
          "ca_chain":    { "type": "string", "description": "Optional intermediate CA chain (PEM)" }
        }
      }
    },
    "delivery": {
      "files": {
        "/run/creds/client.crt":   { "value": "{$credential.client_cert}", "mode": "0444" },
        "/run/creds/client.key":   { "value": "{$credential.client_key}",  "mode": "0400" },
        "/run/creds/ca-chain.pem": { "value": "{$credential.ca_chain}",    "mode": "0444" }
      }
    },
    "authorized_uris": ["https://api.example.com/**"]
  }
}
```

The well-known path is integration-conventional — pick one that matches what the
source server expects. `mode` is an octal **string** (default `"0400"`); set the cert
to `"0444"` if it must be world-readable, keep the key at `"0400"`.

---

## 3. Declarative login (`custom` + `connect.login`)

For services where a **single** stateless HTTP request exchanges a user-supplied
secret (password, API token) for a session credential — no redirect chain, no
impersonation. Exactly one request. Extract the credential from the response with
Arazzo Selector Objects or the AFPS extractor extensions (`cookie`, `jwt`, `regex`).

```jsonc
"auths": {
  "session": {
    "type": "custom",
    "credentials": {
      "schema": {
        "type": "object",
        "required": ["email", "password"],
        "properties": {
          "email":    { "type": "string", "format": "email" },
          "password": { "type": "string", "writeOnly": true }
        }
      }
    },
    "connect": {
      "login": {
        "request": {
          "method": "POST",
          "url": "https://example.com/login",
          "content_type": "application/json",
          "body": "{\"email\":\"{{email}}\",\"password\":\"{{password}}\"}"
        },
        "success_criteria": [
          { "condition": "$statusCode == 200", "type": "simple" }
        ],
        "outputs": {
          "token": "$response.body#/access_token",
          "exp":   "$response.header.X-Expires-After",
          "user":  { "context": "$response.body", "selector": "$.profile.id", "type": "jsonpath" },
          "csrf":  { "from": "cookie", "name": "XSRF-TOKEN" },
          "sub":   { "from": "jwt", "token": "{$credential.token}", "path": "/sub" }
        },
        "expires_in_output": "exp",
        "identity_outputs": ["sub"]
      },
      "limits": { "request_timeout_ms": 10000, "max_response_bytes": 5000000 }
    },
    "delivery": {
      "http": {
        "in": "header",
        "name": "Authorization",
        "prefix": "Bearer ",
        "value": "{$credential.token}"
      }
    },
    "authorized_uris": ["https://api.example.com/**"]
  }
}
```

Each `outputs` entry is one of:

- **Arazzo runtime-expression string** (Arazzo §5.9) — `$statusCode`, `$response.body`,
  `$response.body#/{json-pointer}` (RFC 6901), `$response.header.{name}`;
- **Arazzo Selector Object** (Arazzo 1.1 §5.8.13) — `{ context: "$response.body", selector, type }`
  with `type ∈ "jsonpath" | "jsonpointer"` (RFC 9535 / RFC 6901). AFPS also lists `xpath`;
  Appstrate does not evaluate it and refuses it at import;
- **AFPS extractor object** — `{ from: "cookie", name }`, `{ from: "jwt", token, path }`,
  `{ from: "regex", source, pattern, group }` (extensions Arazzo cannot express). A jwt
  `token` names another, non-jwt output as `{$credential.<name>}`; a regex `source` is
  `$response.body` or `$response.header.<name>`.

The login request's `url`, `body` and `headers` carry the user's login inputs as
`{{name}}` (a field of `credentials.schema`); a `{$…}` expression there is refused at
import, as is a runtime expression or selector `context` the login engine cannot
evaluate. That includes `{$variable.<name>}`: a login request takes no connection
variable, so a declarative login cannot target a per-connection upstream.

Each `{{name}}` value is encoded for the place it takes, so a value never adds a
parameter, a member, a part or a header line (the sidecar does the same for the
`{{name}}` a `connect.tool` login tool writes into its own requests, by their
`Content-Type`, and every `api_call` path for the `{{field}}` an agent writes into a
target, a header or a substituted text body, where a refused value is a
`credential_unusable`):

- `url` — a placeholder that starts the template is a base URL, inserted as is; the
  resulting URL must still match `authorized_uris`. Every other value is percent-encoded
  as one component wherever it sits — a path segment, a query component, a fragment, but
  also a port, a userinfo or a value right after the host or the base. Write the `/` a
  URL needs in the template: `{{base_url}}/login`, `https://example.com/{{tenant}}/login`,
  never `https://example.com{{path}}`, whose `/` would be encoded. A path segment its
  placeholders render empty, `.` or `..` is refused: no encoding keeps it one segment. A URL refused
  for its host (malformed, blocked, outside `authorized_uris`) is a `400 login_url_refused`
  naming the inputs in its authority.
- `body` — by the media type of the `Content-Type` header, else of `content_type`. A
  body holding a `{{name}}` needs one of these, written without a `{{name}}` (a value
  would pick the encoder); otherwise the manifest is refused when it is written and the
  connect fails as `invalid_config` (a login tool's request is answered 400). A header
  name written twice in different case is refused the same way. A body with no
  placeholder is sent untouched:
  - `application/x-www-form-urlencoded` encodes a form component (space → `+`);
  - JSON (`application/json`, `text/json`, `application/x-json`, `application/x-ndjson`,
    any `+json`) escapes a value inside a string literal. A bare `{{name}}` is one JSON
    value of the input's type: the submitted credentials are first typed by
    `credentials.schema`, so a field declared `number` goes as a number
    (`"1234"` → `1234`) and a field declared `string` as a JSON string whatever it
    spells (`"0123"`, `"true"`). A `connect.tool` login tool's inputs are strings: a bare
    position takes them as JSON strings;
  - XML (`application/xml`, `text/xml`, `+xml`) escapes entities, and only splits `]]>`
    in a CDATA section;
  - `multipart/*` (its `boundary` parameter required) refuses a value carrying CR, LF or
    the boundary delimiter, so a value adds no part. On a part's own header lines a
    placeholder must sit inside a quoted string (`filename="{{name}}"`), where a value
    carrying `"` or `\` is refused; outside one (`name={{name}}`, `Content-Type: {{name}}`)
    the request is refused when sent, whatever the value;
  - `text/plain` takes the value as is.
- header values — the value as is; one carrying a line break, another control character
  or a character above U+00FF is refused, and in a `Cookie` header any character outside
  RFC 6265 `cookie-octet` too (`;`, `,`, space, `"`, `\`).

A value refused where it is placed is a `400 login_input_unencodable` naming
`credentials.<name>`.

A login the service refuses is a `400 login_rejected` on `credentials`, as for a
`connect.tool` login: the declared `success_criteria`
failed on an answer below 500, or, with none declared, the service answered 400, 401,
403 or 422. A 404, 405 or 410 (whatever the criteria) and any other answer below 500
that no criterion judges (a 302) are a defect of the integration, a `500`. A service
that cannot be reached, answers 429 or answers 5xx is a `502 login_upstream_unavailable`
relaying its `Retry-After`, and one that does not answer within `request_timeout_ms` a
`504 timeout`.

**A form login should declare `success_criteria`.** AFPS makes them optional, and without
them any 2xx counts as success — but most web apps answer a wrong password with `200` and
the login page again, so the connection is stored with a dead session. Declare what only
the logged-in answer has: the session cookie set, the redirect target, a marker in the
body. The import warns on a form login with none.

```jsonc
"request": {
  "method": "POST",
  "url": "https://app.example.com/login",
  "content_type": "application/x-www-form-urlencoded",
  "body": "username={{username}}&password={{password}}"
},
// The app redirects a successful login to /home and a failed one back to /login.
"success_criteria": [
  { "condition": "$statusCode == 302" },
  { "condition": "/home", "type": "regex", "context": "$response.header.Location" }
],
"outputs": { "sid": { "from": "cookie", "name": "JSESSIONID" } }
```

`success_criteria` is an array of Arazzo Criterion objects (`{ condition, context?, type? }`).
When omitted, success defaults to HTTP 2xx (AFPS-defined; Arazzo leaves HTTP success
undefined). Appstrate evaluates exactly the AFPS §7.7 evaluation profile. Every other form
is refused when the manifest is written (a dependency imported in a bundle gets a warning
instead) and at connect start (`invalid_config`), before any login request is sent:

- `simple` (or `type` omitted): one `<expr> == <operand>` comparison — exactly one `==`;
  no other `=`, `!`, `<`, `>`, `&&`, `||`, `(`, `)` outside a quoted literal; each side a
  runtime expression or a literal, at least one side an expression. A literal is a JSON
  number (`200`, `-1.5`, `2e2`; not `+5`, `.5`, `5.`, `01`, `0x10`), `true`, `false`,
  `null`, or a single-quoted string with `''` for a quote (`'O''Brien'`). Quote every
  string (`$response.body#/status == 'ok'`). Strings compare case-insensitively, as Arazzo
  requires; a number equals a string only when the string is the same JSON number (`'200'`,
  not `' 200'`); an absent value (a missing header or body key) equals nothing. Quotes pair
  across the whole condition, so a JSON pointer key or header name holding an operator
  character, or a quote a later one closes (`$response.body#/it's == 'a'`), is refused:
  check such a key with a `regex` criterion. Appstrate also accepts a double-quoted string
  holding no double quote, which is outside the portable profile. Declare one criterion per comparison (all must pass), omit `success_criteria` to require
  HTTP 2xx, or use `regex` / `jsonpath` for a check an equality cannot express;
- `jsonpath` on `$response.body`, a singular query (`$`, `.name`, `['name']`, `[0]`, `[-1]`);
- `regex` (an ECMA-262 regular expression that must compile) on `$response.body` or one
  `$response.header.<name>`;
- `xpath` is refused.

The same check refuses an output the engine would only find wrong after the login request
is sent: a `regex` pattern that does not compile or does not capture its `group`
(default 1), a `jsonpointer` selector or jwt `path` that is not an RFC 6901 pointer,
and an output that carries both `from` and a Selector field (`context`, `selector`,
`type`): an output is a Selector Object or an extractor, never both.

**Gating rule** (§7.7): a `delivery.*` value template MAY only reference declared
`connect.outputs` (or, for the orchestrated `tool` mode, its declared `produces`), and
only those connection variables the [origin rule](#authorized_uris-and-delivery-the-origin-rule)
allows — none when the auth's upstream is fixed.
Referencing a bootstrap login secret like `{$credential.password}` directly in
`delivery.http.value` is a manifest error — the platform decouples acquisition from
delivery.

A login connection is named by its readable identity, read from the login's outputs and
the outputs promoted by `identity_outputs`: the `account_id` key of its `identity_claims`
map, else an `email` or `account_email` value. An opaque `sub` (as in the
`identity_outputs: ["sub"]` example above) keys the account but does not name the
connection. Without a readable identity, like a pasted credential, it is named by the one
required string field of `credentials.schema` that is not a secret, masked (`al****.com`),
else, when the only required string field is one secret that is not `format: "password"`,
by that key, masked (`fc****f10b`), else `Connexion N`.

**Mark every secret field `writeOnly: true`** (an API key, a token) or
`format: "password"` (a password a human chose, which never names a connection). It is
the one rule the platform reads, never the field's name. The connect form masks the
input of a secret and shows any other field in clear, and a secret beside a non-secret
field never names the connection — so marking the password is also what lets the
username do it.

Anything stateful (cookie jars, multi-step CAS, CSRF token scraping, redirect
following) does **not** belong here — use an orchestrated `tool` (§4 / §5).

---

## 4. Orchestrated, per-run (`custom` + `connect.tool` + `run_at: "run-start"`)

The integration ships an MCP tool that performs the login in code. With
`run_at: "run-start"`, the dashboard **only stores the user's login secret**; the
session is minted fresh inside each agent run's sidecar by the connect-login
primitive. Set `persist_login_secret: true` so the tool can re-bootstrap an expired
session without re-prompting.

`connect.tool` is loosely-defined in AFPS §7.7 — its field shapes are
deliberately experimental at the spec level. The Appstrate platform carries its
fields under the `dev.appstrate/connect` vendor extension key in `_meta` (§10).

```jsonc
"auths": {
  "login": {
    "type": "custom",
    "credentials": {
      "schema": {
        "type": "object",
        "required": ["email", "password"],
        "properties": {
          "email":    { "type": "string", "format": "email" },
          "password": { "type": "string", "writeOnly": true }
        }
      }
    },
    "connect": {
      "tool": { "name": "perform_login" },
      "_meta": {
        "dev.appstrate/connect": {
          "tool": "perform_login",
          "run_at": "run-start",
          "persist_login_secret": true,
          "reauth_on": [401],
          "produces": ["JSESSIONID"]
        }
      }
    },
    "delivery": {
      "http": {
        "in": "header",
        "name": "Cookie",
        "value": "JSESSIONID={$credential.JSESSIONID}"
      }
    },
    "authorized_uris": ["https://app.example.com/**"]
  }
}
```

- `tool` (string) — name of the MCP tool the platform invokes to acquire the
  credential. Auto-hidden from the agent's tool picker (it's a credential-acquisition
  primitive, not an agent capability).
- `run_at` (`"run-start" | "link"`) — when the tool runs.
- `persist_login_secret` (boolean) — store the user's bootstrap secret so the tool can
  re-run without re-prompting.
- `reauth_on` (array of integers) — upstream HTTP status codes that trigger a re-run
  mid-run (typically `[401]`). The MITM proxy signals the sandbox to re-mint the
  session.
- `produces` (array of strings) — the authoritative set of injectable names the tool
  returns: once declared, a login returning any other name fails. These are the names you can
  reference in `delivery.*.value` as `{$credential.<name>}`.
- `delivery.http` — a session cookie is sent as a `Cookie` header whose value names the
  cookie. AFPS also defines `in: "cookie"`, which the import refuses in favour of that header.
  See [`delivery.http.in`](#deliveryhttpin--header-or-query-parameter).

> **Where the tool is named.** `connect.tool` must be present for either orchestrated mode.
> The name is read from `connect._meta["dev.appstrate/connect"].tool`, else from the AFPS
> location `connect.tool.name`; one of the two is enough, and the first wins when both are set.
> The same reading (`connectToolName`, `@appstrate/core/integration`) runs the tool and hides it
> from the agent.
>
> The other Appstrate-specific fields (`run_at`, `persist_login_secret`, `reauth_on`,
> `produces`) live under `_meta["dev.appstrate/connect"]` only. An unknown key there is refused
> when the manifest is written.

---

## 5. Orchestrated, at link (`custom` + `connect.tool` + `run_at: "link"`)

Same orchestrated tool, but the login runs **once** in an ephemeral connect-run when
the user clicks "Connect" (e.g. capturing a durable cookie). The platform launches a
stripped sidecar, runs the untrusted tool, captures the credential bundle, and tears
down.

```jsonc
"auths": {
  "session": {
    "type": "custom",
    "connect": {
      "tool": { "name": "perform_login" },
      "_meta": {
        "dev.appstrate/connect": {
          "tool": "perform_login",
          "run_at": "link",
          "produces": ["session_cookie"]
        }
      }
    },
    "delivery": {
      "http": {
        "in": "header",
        "name": "Cookie",
        "value": "session={$credential.session_cookie}"
      }
    },
    "authorized_uris": ["https://app.example.com/**"]
  }
}
```

Choose `link` when the credential is durable and acquired once. Choose `run-start`
when each run needs a fresh session from a stored secret.

Cookies the upstream sets during a proxy session (one `X-Session-Id` and connection on
the platform proxy, one run and connection in a run's `api_call`), on any hop of a redirect chain, are filed
under the host that set them and replayed there, winning by name over an injected cookie
credential: a rotated session sticks, a deletion falls back to the injected value.
Cookies are host-only: `Domain` and `Path` are ignored (a same-name cookie set for another
path still shadows the injected one on that host), and two hosts share cookies only when
both are literal `authorized_uris` entries. On a redirect to another origin, every path
(platform proxy, a run's `api_call`, CLI) keeps the Cookie credential when the allowlist names that
origin and strips it otherwise.

---

## When a connection is optional

`_meta["dev.appstrate/connection"].requirement` states what the integration asks of a
connection: `required` (it cannot work without one) or `optional` (its `remote` server
also answers without a credential). Either value needs at least one auth. `optional` is
refused on another source, beside an auth marked `_meta["dev.appstrate/auth"].required:
true`, or with a `{$variable.…}` server URL. What a run then does is described in
[MCP server integrations](../site/integrations/mcp-integrations.mdx#a-connection-that-is-optional).

---

## `tools_policy` — per-tool authorization metadata

`tools_policy` (renamed from 1.x `tools` in AFPS) is an OPTIONAL table keyed by tool
name. It carries per-tool authorization metadata for `local` and `remote` sources.
Whether its keys also bound the names an agent can select, and the names
`default_tools` may hold, depends on the source:

- `source.kind: "local"` — the catalog is the inline `source.server.tools` array
  (advisory; absent means the server's own `tools/list` is the catalog at run time). `tools_policy` is a **sparse policy overlay** on it: it need
  not name every tool, and a key adds no tool.
- `source.kind: "remote"` — the catalog is the endpoint's, read at run time. Once
  `tools_policy` declares any tool, its keys are what `default_tools` may name (another
  name is `invalid_manifest`). On a closed catalog (the default), an agent selects by
  name a declared tool or one the organization approved; another name is refused
  (`unknown_tool`), and any other tool the endpoint lists is unavailable until the
  organization approves it. With `allow_undeclared_tools: true`, an agent may select any
  name, or `"*"`, and an undeclared tool needs no approval. A tool that holds an
  approval, declared or not, runs only at an approved definition
  ([Remote tool approvals](../site/integrations/remote-tool-approvals.mdx)). So declare
  every tool an agent should be able to pick or inherit, with `{}` for one that needs no
  scope. With no `tools_policy` at all, the manifest names no MCP tool, and a
  `default_tools` entry is checked only against the names it hides.
- `source.kind: "none"` — there is no MCP-tool catalog and `tools_policy` is
  generally not used; the tools are the `api_call` capabilities.

For every source, `api_call` capabilities add their tools to the catalog and
`hidden_tools` removes names from it.

```jsonc
"tools_policy": {
  "list_issues": {
    "required_scopes": { "oauth": ["repo"] }
  },
  "create_issue": {
    "required_scopes": { "oauth": ["repo", "issues:write"] }
  }
}
```

- `required_scopes` (per-auth map `{ <authKey>: string[] }`) — scopes the tool
  requires, keyed by the `auths.<key>` entry that grants them. Each key MUST be a
  declared `auths` entry, and its scopes MUST be ⊆ that auth's `scope_catalog`. A
  tool MAY list scopes under multiple auths. The selected scopes union into the
  agent-install scope set (§7.4) per auth. This is consent inference only — an auth
  absent from the map serves the tool with no scope requirement, and it is NOT an
  exclusivity lock: any connected auth (e.g. a `pat` alongside `oauth`) may still
  serve the tool at runtime.

### `hidden_tools`

`hidden_tools` is an OPTIONAL array of tool names that exist in the canonical catalog
but MUST NOT be exposed to the agent's tool picker / `tools/list` surface. Tools
referenced by a `connect.tool` (run-start primitives) are auto-hidden, so
`hidden_tools` only needs to enumerate the remaining names to suppress.

```jsonc
"hidden_tools": ["internal_debug_dump", "vendor_legacy_endpoint"]
```

### `default_tools`

`default_tools` (Appstrate extension, being standardised in AFPS: afps-spec#39) is the
OPTIONAL tool selection an agent inherits when it declares the integration without
`integrations_configuration.<id>.tools`: an array of tool names.

```jsonc
"default_tools": ["list_issues"]
```

- An integration that declares none has no default, and the platform supplies none:
  every agent MUST select its tools explicitly. An agent that selects nothing is
  refused at publish and import (`no_tools_selected`). A draft or inline run of it
  aborts at boot once it binds a connection to the integration; when no auth of the
  integration is mandatory (`_meta["dev.appstrate/auth"].required`) and the agent
  neither marks it `required` nor selects a scope, the dependency is inert and the run
  starts without the integration.
- A declared default is what an agent that chooses nothing can call. List what such an
  agent should have, and declare each tool's scopes in `tools_policy`: a new connection
  whose kickoff sends no `scopes` requests the auth's `required_scopes` plus the scopes of the
  default tools, so it can serve every default tool.
- An entry the platform judges unexposed is refused when the manifest is written
  (`400 validation_failed`, carrying an `invalid_manifest` error on
  `manifest.default_tools`): for every source, a name `hidden_tools` lists, a
  `connect.tool` name or the upload companion of a hidden `api_call`; for a `none`
  source declaring no `_meta` key outside `dev.appstrate/`, a name outside its
  catalog; for a `remote` source that declares a `tools_policy`, a name outside its
  catalog; for a `local` source that declares `source.server.tools`, a name outside it, on create,
  save, import and publish. A
  `remote` source with no `tools_policy` is judged no further: a name its endpoint
  does not serve selects nothing at run time.
- `"*"` is accepted only with `allow_undeclared_tools: true`, and grants whatever the
  upstream advertises. Prefer names.

---

## URI restrictions (`authorized_uris` / `allow_all_uris`)

Every auth method MAY restrict which upstream URIs the integration may send
credentials to (§7.9):

- `authorized_uris` (array of strings) — allowed upstream URI patterns. Glob: `*`
  matches within one path segment, and in the host it spans dots; `**` (multi-segment).
- `allow_all_uris` (boolean, default `false`) — explicit override permitting any
  upstream URI. Treated as **security-sensitive** by consumers; surface a warning to
  the user. Appstrate honours it only on a call that carries no credential (below).

Consumers MUST NOT send credentials to URIs outside the authorized set unless
`allow_all_uris` is explicitly `true`. URL-encoding bypass, fragment injection, and
open-redirect chains MUST NOT cross the allowlist (§8.6).

A call that carries a credential — one the caller templates (`{{field}}`) into the
target, a header or a substituted body, or one the proxy injects itself
(`injectsCredential`) — loses `allow_all_uris`: the target and every redirect hop must
match `authorized_uris`, and the call is refused when there is none or when an entry
lets the caller pick the host (`https://**`, `https://*.com/**`). The sidecar, the CLI
resolver and the platform proxy share this rule (`credentialUrlPolicy`); the sidecar's
MITM listener refuses the same calls. An auth that declares no `authorized_uris` and
not `allow_all_uris` has every `api_call` refused, credential or not: an empty
authorized set authorizes nothing.

A wildcard in the host is bounded only when it sits under a registrable domain written
literally in the entry, judged with the [Public Suffix List](https://publicsuffix.org/)
(its ICANN and private sections): `https://*.zendesk.com/**` and
`https://*.example.co.uk/**` are bounded; `https://*.co.uk/**`, `https://*.github.io/**`,
`https://*.googleapis.com/**`, `https://*.supabase.co/**` and `https://*.workers.dev/**`
are not, since the list makes those suffixes public. List such hosts literally
(`https://sheets.googleapis.com/**`), or, when each customer's host sits under such a
suffix, render it from the connection: `https://{$credential.shop_domain}/**`, with the
field validated in `credentials.schema` (a `pattern`) so the rendered host is the one the
API serves. A literal host is bounded whatever its suffix.

Since a host `*` also matches dots, each target is judged as well: a credential reaches a
host a wildcard matched only when that host's own registrable domain lies inside the
literal part of the entry. `https://*.amazonaws.com/**` carries it to
`sts.amazonaws.com` or `iam.amazonaws.com`, but never to a host of a whole region the list
names (every `*.us-east-1.amazonaws.com`, `dynamodb.us-east-1.amazonaws.com` included) nor
to any S3 host (`s3.amazonaws.com`, `bucket.s3.eu-west-1.amazonaws.com`): list those hosts
literally.
The list bounds only the suffixes their operators declare there: the same wildcard still
reaches customer-named endpoints AWS has not listed
(`search-<domain>.eu-west-1.es.amazonaws.com`, a regional search domain), so list hosts
literally wherever that matters.

An integration whose endpoint is per-connection declares it as a URL-form entry
instead of `allow_all_uris`: `"{$credential.site_url}/**"`, or
`"{$credential.webhook_url}"` for one exact URL. The placeholder comes first, alone,
followed by nothing or a suffix starting with `/`; the field must be declared and
`required`. Each connection's list is rendered from its value — an absolute
`http(s)` URL without userinfo, `#`, an empty `?` or `*`, and without a query string
unless the entry is the bare placeholder: `"{$credential.webhook_url}"` is matched
exactly, so a Google Chat or Power Automate URL keeps its `?key=…&token=…` without
widening anything, while a query before a `/**` suffix is refused. Every redirect hop
must match that exact URL too, so a webhook that redirects elsewhere (Google Apps
Script `…/exec` → `script.googleusercontent.com`) is refused. A value that does not
qualify drops the entry, so a connection left with no entry has every call refused;
the platform therefore refuses such a value when the connection is created or its
credentials are updated (a 400 `validation_failed` naming `credentials.<field>` and
the form it must take, never the value).
Prefer the exact form when the host is shared between tenants (`hooks.slack.com`).
Rendered entries never exempt a host from the SSRF blocklist, and never share cookies.

What the guard covers is narrow. A templated credential cannot leave
`authorized_uris`, which bound host and path, not tenant: an allowlisted multi-tenant
API such as `https://discord.com/api/**` still reaches other tenants' endpoints on that
path. An auth whose credential the proxy injects over HTTP (`delivery.http`, or its
type's default header) must name its hosts: the platform refuses a manifest that gives
it `allow_all_uris: true`, no `authorized_uris`, or a host-unbounded `authorized_uris`
entry when it is written (`findUnboundedInjectedCredentials`,
`@appstrate/core/integration`), and the proxies refuse such a call at run time.

The runtime layer (sidecar MITM) enforces this on the wire, including across redirect
hops (per-hop allowlist check, per-hop SSRF gate with the connection pinned to the
validated address, credential stripped on a hop to an origin the allowlist does not
name). For a `source.kind: "local"` integration run in Docker, the same list is also the
runner's whole network egress: a destination it does not grant is refused, and an
auth that declares neither `authorized_uris` nor `allow_all_uris` gives its runner no
way out at all. Only patterns with a `scheme://` count for raw TCP traffic: a pattern
without a port grants only the scheme's default port (443 for https/wss, 80 for
http/ws, 22 for ssh/sftp, none for any other scheme), and a bare `scheme://**` grants
any host on any port.

A `uv` server builds its venv at startup (`uv run` fetches the dependencies from the
package index) through that same egress, and the platform makes no exception for it:
either list the index in `authorized_uris` (`https://pypi.org/**` and
`https://files.pythonhosted.org/**`, or your private index), or vendor the
dependencies in the bundle.

When the target depends on what the user enters (a self-hosted server), reference a
connection field with `{$credential.<field>}`:

```jsonc
"authorized_uris": ["ssh://{$credential.host}:{$credential.port}"]
```

The field must be declared and listed in `credentials.schema.required`, and the entry
must start with `scheme://` with its placeholders in the host and port only (never in
the path or query) — or be a URL-form entry (`{$credential.site_url}/**`, above).
Credential templates are refused on an `oauth2` auth and on an auth that declares
`connect`, whose credential the user does not supply; such an auth bounds a per-connection
upstream with a [connection variable](#connection-variables-variables) instead. At run
time a host or port value containing anything but letters, digits, `.` and `-`, or made
only of dots, drops the pattern, so a user cannot add a wildcard, a separator or another
host.

---

## Connection variables (`variables`)

Use connection variables when **where** the integration connects depends on the
connection: a product offered both as a hosted service and self-hosted (GitLab, Twenty),
a product that is only ever self-hosted (Coolify), a tenant subdomain. The user enters the
values when creating the connection, **before** any authorization step, and every auth of
the integration shares them — so one package serves every instance, and each connection
reaches only its own (AFPS §7.12).

Variables are not credentials. The platform stores them in plaintext, shows them on the
connection and may log them; never declare a secret as a variable — a token belongs in
`credentials.schema`. Prefer a variable over a `{$credential.<field>}` URL as soon as the
value must choose the MCP endpoint or the OAuth authorization server: a credential
field can do neither, and is not allowed at all on an `oauth2` auth.

```jsonc
"variables": {
  "schema": {
    "type": "object",
    "properties": {
      "base_url": {
        "type": "string",
        "format": "uri",
        "pattern": "^https?://",
        "title": "URL de l'instance GitLab",
        "description": "Racine de votre instance, sans chemin (ex. https://gitlab.example.com).",
        "default": "https://gitlab.com"
      }
    },
    "required": ["base_url"]
  }
}
```

- `variables.schema` is a self-contained JSON Schema 2020-12 object (local `$ref` only)
  with at least one property. Each property is a variable: its name matches
  `^[a-z][a-z0-9_]*$`, its `type` is `"string"`, and it is listed in `required` — which
  names nothing else. Constrain the value with `format`, `pattern` or `enum`.
- `title` and `description` label the form field (French for an Appstrate system
  package, like every other user-facing string). `default` only prefills the form; a
  connection's value is always one the user submitted.
- Variables and credential fields are separate namespaces and may share a name.

### Where a variable may appear

`{$variable.<name>}` is accepted in exactly these places, and every reference must name a
declared variable — anything else is refused when the manifest is saved, published or
imported:

| Field                                                                                   | Form                               |
| --------------------------------------------------------------------------------------- | ---------------------------------- |
| `source.remote.url`                                                                     | URL template                       |
| `auths.<key>.issuer` (`oauth2`)                                                         | URL template                       |
| `auths.<key>.authorized_uris[i]`                                                        | URL form or authority form (below) |
| `auths.<key>.delivery.http.value`, `delivery.env.<n>.value`, `delivery.files.<p>.value` | value template, raw substitution   |

Endpoints (`authorization_endpoint`, `token_endpoint`, `userinfo_endpoint`), `resource`,
`setup_guide` and every other field stay literal: an endpoint chosen apart from the
issuer would receive the client credentials of the issuer's client.

### URL templates: URL form vs host form

A URL template takes one of two forms:

- **URL form** — the placeholder, then nothing or a path: `{$variable.base_url}/api/v4/mcp`.
  The value is a whole URL: absolute, `http` or `https`, a host, no userinfo, no query
  (not even an empty `?`), no fragment, no `*`. With a path, the template renders as the
  value's origin and path with every trailing `/` removed, followed by the template's
  path: `https://git.example.com/gitlab/` renders
  `https://git.example.com/gitlab/api/v4/mcp`. Without one, it renders as the value
  itself, normalised (`https://gitlab.com` → `https://gitlab.com/`). Use it when users
  type an address — it covers a server under a path prefix.
- **Host form** — `https://`, the placeholder, literal labels, then nothing or a path:
  `https://{$variable.tenant}.example.com/mcp`. The value is one or more labels of
  letters, digits and `-` (no leading or trailing `-`); the rendered host is at most 253
  characters, and is lowercased like every rendered host (the platform uses the WHATWG
  serialisation). Use it for a tenant name on the vendor's
  own domain.

A path is `/`-prefixed segments of letters, digits and `-._~!$&'()+,;=:@` (no empty,
`.` or `..` segment), optionally ending with `/`. Rendering is plain concatenation,
never relative resolution.

The value must be `https` in practice: the platform's egress check refuses a rendered
`http` URL unless the operator lists its host in `EGRESS_ALLOW_INTERNAL_HOSTS`, and
refuses a private, loopback or metadata address whatever the scheme. Declaring
`"pattern": "^https?://"` keeps that operator option open; `"^https://"` closes it in
the form.

A connection whose values would leave a template its auth uses unrenderable is refused
when it is created (400 `validation_failed` on `variables.<name>`), and a value can only
change through a reconnect, which acquires a new credential for the new upstream.

### `authorized_uris` and delivery: the origin rule

An `authorized_uris` entry carrying a variable takes the URL form
(`{$variable.base_url}/api/v4/**`, rendered like a URL template followed by the suffix)
or the authority form with the variable filling the host, alone or before literal labels,
and no port (`https://{$variable.tenant}.example.com/**`).

On an `oauth2` auth, or one that declares `connect`, the credential is issued for an
upstream, and a URL template may choose it:

| Auth                       | Template that chooses the upstream                                        |
| -------------------------- | ------------------------------------------------------------------------- |
| `oauth2`                   | a templated `source.remote.url` (the resource), else a templated `issuer` |
| `custom` + `connect.tool`  | a templated `source.remote.url`                                           |
| `custom` + `connect.login` | none — a login request takes no variable, so its upstream is fixed        |

Two rules follow, both so that a credential reaches only the origin it was issued for:

- each `authorized_uris` entry carrying a variable must **share that template's origin**:
  the same leading placeholder in the URL form; in the authority form, the same scheme
  and host as a host-form template. With `"url": "{$variable.base_url}/api/v4/mcp"`,
  `{$variable.base_url}/api/v4/**` qualifies and `https://{$variable.base_url}/**` or an
  entry over another variable does not;
- a `delivery` value template may reference only the variables of that template.

When the upstream is fixed — no templated remote URL or issuer, or a `connect.login`
auth — neither an entry nor a delivery template of the auth may carry a variable: it
would send a fixed issuer's credential wherever the user points. On an `api_key`,
`basic`, `mtls` or `custom` auth without `connect` the user supplies the credential
itself, and any declared variable may bound or shape it.

### OAuth against the server the user named

When `source.remote.url` (or an `oauth2` `issuer`) is a template, the authorization
server is the user's choice, not yours. Declare no endpoint and no `resource`. For a
templated remote URL the platform fetches the RFC 9728 protected-resource metadata of the
rendered URL in the MCP order — the `resource_metadata` of a `WWW-Authenticate`
challenge, the path-inserted well-known location, the root one — and uses a document only
when its `resource` is the identifier that location was derived from (the rendered URL,
or its origin for the root location), trying the next location otherwise. It then takes
the entry of `authorization_servers` equal to the rendered `issuer` when you declare one
— a template over the remote URL's variables — and otherwise one with the rendered URL's
origin, and refuses the connection when there is none. Endpoints come from RFC 8414
discovery of that server alone, and the RFC 8707 `resource` is always sent for a remote
source. The client is this instance's OAuth Client ID Metadata Document for that server
when the server advertises `client_id_metadata_document_supported` and the instance is
served from a public https `APP_URL` (nothing is registered), else one registered by
RFC 7591 Dynamic Client Registration as a public client, one per authorization server and
integration (and space); either way the redirect URI is distinct per server.

Declare `issuer` when the product may be served under a path prefix: its authorization
server is then `https://host/prefix`, which does not have the origin of the rendered URL.
`@appstrate/gitlab-mcp` declares `"issuer": "{$variable.base_url}"` for that reason.

A server offering neither (or only CIMD, to an instance on localhost) cannot be connected: an admin cannot
register a client by hand for an auth whose server each connection names. Declare
`token_endpoint_auth_method: "none"` and the scopes the server expects in
`required_scopes`.

### Examples

GitLab — one OAuth auth, gitlab.com by default, any self-managed instance by URL
(`scripts/system-packages/integration-gitlab-mcp-1.0.2/manifest.json`):

```jsonc
"source": {
  "kind": "remote",
  "remote": { "url": "{$variable.base_url}/api/v4/mcp", "transport": "streamable-http" }
},
"variables": {
  "schema": {
    "type": "object",
    "properties": {
      "base_url": { "type": "string", "format": "uri", "pattern": "^https?://", "default": "https://gitlab.com" }
    },
    "required": ["base_url"]
  }
},
"auths": {
  "oauth": {
    "type": "oauth2",
    "issuer": "{$variable.base_url}",                // the instance, path prefix included
    "token_endpoint_auth_method": "none",
    "code_challenge_methods_supported": ["S256"],
    "required_scopes": ["mcp"],
    "authorized_uris": ["{$variable.base_url}/api/v4/**"],
    "delivery": {
      "http": { "in": "header", "name": "Authorization", "prefix": "Bearer ", "value": "{$credential.access_token}" }
    }
  }
}
```

Coolify — always self-hosted, so no `default`, and a team token the user pastes
(`scripts/system-packages/integration-coolify-mcp-1.0.2/manifest.json`):

```jsonc
"source": {
  "kind": "remote",
  "remote": { "url": "{$variable.base_url}/mcp", "transport": "streamable-http" }
},
"variables": {
  "schema": {
    "type": "object",
    "properties": {
      "base_url": { "type": "string", "format": "uri", "pattern": "^https?://" }
    },
    "required": ["base_url"]
  }
},
"auths": {
  "api_key": {
    "type": "api_key",
    "credentials": {
      "schema": {
        "type": "object",
        "properties": { "token": { "type": "string", "writeOnly": true } },
        "required": ["token"]
      }
    },
    "authorized_uris": ["{$variable.base_url}/**"],
    "delivery": {
      "http": { "in": "header", "name": "Authorization", "prefix": "Bearer ", "value": "{$credential.token}" }
    }
  }
}
```

`@appstrate/twenty-mcp` combines both shapes: one OAuth auth and one API-key auth over
the same `base_url`.

---

## `setup_guide`

Human-facing instructions for configuring credentials — typically how to register an
OAuth client.

```jsonc
"setup_guide": {
  "steps": [
    { "label": "Create a Google Cloud project", "url": "https://console.cloud.google.com/projectcreate" },
    { "label": "Configure the OAuth consent screen", "url": "https://console.cloud.google.com/apis/credentials/consent" },
    { "label": "Create OAuth credentials", "url": "https://console.cloud.google.com/apis/credentials" }
  ]
}
```

Steps are static: a step's `label` and `url` cannot reference a connection variable.
They are admin setup for registering an OAuth app, so a remote MCP integration whose
client is registered dynamically, or one with no OAuth auth, ships none. What a user
needs while connecting — where to find the instance URL, which screen creates the token,
what the server's administrator must enable first — goes in the `description` of the
variable or credential field, which the connect form renders next to its input.

`callback_url_hint` is auth-method-scoped (`auths.<key>.callback_url_hint`), since the
callback URL depends on the OAuth client registered with the IdP. Use the
`{{callback_url}}` placeholder (this one is **not** a runtime expression — it is a
UI-side substitution the dashboard performs when rendering the hint):

```jsonc
"callback_url_hint": "https://example.com/oauth/clients/new?redirect_uri={{callback_url}}"
```

The dashboard substitutes `{{callback_url}}` with the callback it will actually send for
the client being configured — the client's own `redirect_uri` override when it has one,
else the platform callback. Substitution is raw, with no percent-encoding, because a hint
is prose as often as it is a deep link; in the deep-link form the value lands in a query
parameter, where RFC 3986 §3.4 already permits the `:` and `/` an unencoded URL
contributes. A hint that resolves to a whole `http(s)` URL is rendered as a link, anything
else as text — the string is publisher-controlled, so it never becomes a navigation sink.

Write the hint to name the screen and field, not to restate the URL: the dashboard already
shows the callback with a copy button right above the form. A hint that omits
`{{callback_url}}` is something the UI could have hard-coded, and a conformance test
rejects it.

---

## Security notes

- The login secret travels in the run's `inputs` plane and is substituted
  **proxy-side** by the sidecar's MITM — the integration's tool code never reads it,
  and it is never logged.
- `connect` is valid on `type: "custom"`, and its `login` mode on `type: "oauth2"`
  too ([First token by `connect.login`](#first-token-by-connectlogin)); declare
  **exactly one** of `login` or `tool`.
- The declarative `login` request is bounded by `limits` (`request_timeout_ms`,
  `max_response_bytes`); the orchestrated `tool` runs in the sandboxed runner with
  the per-run CA and MITM envelope.
- `credentials.schema` `$ref` MUST be local fragment-only (`#/...`) — external or
  remote `$ref` is rejected to prevent schema-fetch SSRF (§7.5, §8.7).
- `delivery.http` (proxy injection) and `delivery.env` / `delivery.files` (server
  holds the secret, or the call places it) are mutually exclusive per auth method. Use `http` whenever the
  source server has no business reading the credential.
- For OAuth discovery, the consumer MUST validate `issuer` equality before using any
  endpoint from a `.well-known/` document (§7.3, §8.7).
- A URL rendered from connection variables is chosen by the user who creates the
  connection, not by the author (§7.12, §8.6): the platform egress-checks it like any
  user-supplied URL, and treats every URL a response to it hands back (discovery
  documents, `WWW-Authenticate`, redirects) the same way.
