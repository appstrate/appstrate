// SPDX-License-Identifier: Apache-2.0

import { MAX_REQUIRED_SCOPES } from "@appstrate/core/www-authenticate";
import { TOOL_DESCRIPTOR_REDUCTIONS } from "@appstrate/mcp-transport";
import { extensibleEnum } from "../extensible-enum.ts";
import { PROXY_STATUS_HEADER, STD_RESPONSE_HEADERS } from "../headers.ts";
import { problemContent } from "../responses.ts";
import { proxyConnectionVerdictProperties } from "./integrations.ts";

/**
 * Credential proxy endpoint: a remote runner's calls for its run (`X-Run-Id`), and
 * calls outside any run.
 *
 * Accepts bearer auth: API keys (headless / GitHub Action) or OIDC-issued JWTs
 * (interactive CLI device-flow, dashboard second-party apps). Cookie
 * sessions are rejected.
 *
 * The handler is registered as `router.all("/proxy", …)` because upstream
 * provider semantics are method-defined (Gmail, ClickUp, etc. all rely on
 * GET/POST/PUT/PATCH/DELETE). A POST-only route would silently 404 every
 * non-POST tool call, which agents paraphrase as "the API is unavailable".
 * Each accepted verb is documented below with the same operation shape.
 */

const proxySharedDescription =
  "Sends an HTTP request to an integration's API, adds the stored credentials server-side and returns the upstream's answer. The caller never sees the credentials. `X-Target` gives the URL; the method, headers and body are forwarded.\n\n" +
  "**Authentication.** Bearer only: an API key or an OIDC-issued JWT. Cookie sessions are refused. An `X-Session-Id` stays bound to the first API key or user that used it.\n\n" +
  "**For a run** (`X-Run-Id`). Needs `credential-proxy:call` (`agents:run` does not grant it). The run is one of your own remote runs, in progress, and the call reaches only the connections it bound.\n\n" +
  "**Outside a run.**\n\n" +
  "- With `credential-proxy:call`: your connections and those shared into the space, chosen as for a run there (org defaults apply, agent pins do not).\n" +
  "- With `credential-proxy:call-own` alone: your own connections only, and none of an integration under an enforced org default.\n\n" +
  "`credential-proxy:call` includes `call-own`. `GET /api/credential-proxy/connections` lists the candidates. A space with `credential_proxy_open: false` answers `403 credential_proxy_closed`, whatever the role.\n\n" +
  "**Target.** Any HTTP endpoint covered by the auth's `authorized_uris`, whatever the integration's `source_kind`. MCP tools are not called here. A `remote` integration's tools go through `/api/credential-proxy/tools` and `/tools/call` (its MCP endpoint as target is `remote_mcp_endpoint_not_proxied`); a `local` integration's run only inside a run.\n\n" +
  "**End users.** With an API key, `Appstrate-User` makes that end user the caller, as their own OAuth token does: only their own connections are reached, outside a run, whatever the key holds.\n\n" +
  "**Placeholders.** `{{credential_field}}` in the URL or a header is replaced by the connection's value: URL-encoded in a URL (inserted unchanged when it starts the URL), unchanged in a header. With `X-Substitute-Body: 1` the body is substituted too, escaped for its `Content-Type`:\n\n" +
  "- JSON: escaped inside a string; a bare `{{field}}` becomes a JSON string.\n" +
  "- form, XML: escaped. `text/plain`: unchanged.\n" +
  '- multipart: a value with a line break or the boundary is refused; in a part header the placeholder must be inside a quoted string, and the value may hold no `"` or `\\`.\n\n' +
  "**Substitution refusals.**\n\n" +
  "- `400 invalid_request`: a placeholder in a body of another, missing or templated `Content-Type`, or one header name written twice in different case. A body without placeholders is sent unchanged.\n" +
  "- `502 credential_unusable`: a value cannot go where it is placed (line break in a header, character not allowed in a cookie, `.` or `..` path segment), or leaves a path segment empty.\n\n" +
  "Control headers that are on or off take `1` or `0`; any other value is a 400. An `Idempotency-Key` is forwarded to the upstream; Appstrate does not de-duplicate on it.\n\n" +
  "Every response carries `Proxy-Status` (RFC 9209): `appstrate; received-status=<n>` for an upstream answer, relayed at any status (one outside 200-599 as a 502); `appstrate; error=<type>` for an answer of the proxy, whose `code` names the cause.";

const proxyParameters = [
  {
    name: "X-Space-Id",
    in: "header",
    required: true,
    description: "Space id (spc_…) the API key is scoped to.",
    schema: { type: "string" },
  },
  {
    name: "X-Integration-Id",
    in: "header",
    required: true,
    description: "Scoped integration package name (e.g. `@afps/gmail`).",
    schema: { type: "string" },
  },
  {
    name: "X-Target",
    in: "header",
    required: true,
    description:
      "URL to call. It may contain `{{credential_field}}` placeholders (e.g. `{{site_url}}/wp-json/…`) and must be absolute once they are replaced.\n\n" +
      "It must match the auth's `authorized_uris` unless the auth sets `allow_all_uris`. That setting is ignored when the call places a credential value (in the URL, a header or a substituted body): every hop must then match, and an empty list refuses the call.\n\n" +
      "A redirect leaving `authorized_uris` is not followed and the 3xx is returned as is; on a call that places a credential value it is `403 unauthorized_target` instead. A URL with userinfo (`user:pass@host`) is also `403 unauthorized_target`.",
    schema: { type: "string" },
  },
  {
    name: "X-Session-Id",
    in: "header",
    required: true,
    description:
      "Session id chosen by the caller (a UUID v4). It scopes the cookie jar; the CLI uses a new one per invocation.",
    schema: { type: "string" },
  },
  {
    name: "X-Substitute-Body",
    in: "header",
    required: false,
    description:
      "When `1`, the request body is decoded as UTF-8 and `{{field}}` placeholders " +
      "are substituted, each value escaped for the body's `Content-Type`, which must " +
      "then be JSON, form, XML, multipart or `text/plain`. Ignored on " +
      "verbs that do not carry a body (GET, DELETE).",
    schema: { type: "string", enum: ["0", "1"] },
  },
  {
    name: "Appstrate-User",
    in: "header",
    required: false,
    description:
      "Acts as this end user (API key only). The call reaches their own connections, never one shared into the space, and cannot name a run (`X-Run-Id`).",
    schema: { type: "string", pattern: "^eu_" },
  },
  {
    name: "X-Stream-Request",
    in: "header",
    required: false,
    description:
      "When `1`, the request body is forwarded as a stream instead of being buffered. The size limits stay the same. Nothing is substituted in the body, and a 401 cannot be replayed (see `X-Auth-Refreshed`). Ignored on verbs without a body (GET, DELETE).",
    schema: { type: "string", enum: ["0", "1"] },
  },
  {
    name: "X-Stream-Response",
    in: "header",
    required: false,
    description:
      "When `1`, stream the upstream response body through the 100 MB streaming cap " +
      "instead of buffering it. Skips the buffered `max_response_bytes` truncation, so " +
      "`X-Truncated` is not emitted; an oversized stream is aborted rather than truncated.",
    schema: { type: "string", enum: ["0", "1"] },
  },
  {
    name: "X-Max-Response-Size",
    in: "header",
    required: false,
    description:
      "Optional cap (in bytes) on the buffered upstream response before truncation. " +
      "Clamped to `CREDENTIAL_PROXY_LIMITS.max_response_bytes`. Ignored when " +
      "`X-Stream-Response: 1` is set.",
    schema: { type: "string" },
  },
  {
    name: "X-Run-Id",
    in: "header",
    required: false,
    description:
      "Run this call is made for, sent by the runner executing it (`appstrate run --report`). Needs `credential-proxy:call`.\n\n" +
      "It must be your own remote run, in progress, in this space. Otherwise: 404 (unknown here), 403 (another actor's run, or one the platform executes) or 400 (finished).\n\n" +
      "The call then reaches only the connections the run bound to the integration:\n\n" +
      "- one: it is used;\n" +
      "- several: name one with `X-Connection-Id` (`409 must_choose_connection`; `400 connection_not_in_run` for another id);\n" +
      "- none, or one since deleted or unshared: 404;\n" +
      "- one that needs reconnecting: `409 needs_reconnection`.\n\n" +
      "Without this header the call is made outside a run (see `X-Connection-Id`).",
    schema: { type: "string" },
  },
  {
    name: "X-Connection-Id",
    in: "header",
    required: false,
    description:
      "Connection to use (a UUID, else 400). With `X-Run-Id` it must be one the run bound. Without it, the result depends on your permissions.\n\n" +
      "**`credential-proxy:call-own` only** (your own connections; non-enforced org defaults do not apply):\n\n" +
      "- enforced org default on the integration: `403 call_permission_required`, whatever is named;\n" +
      "- a named id: used when it is yours and of this integration, else `404 credential_not_found`;\n" +
      "- nothing named: your single connection; none is 404, several `409 must_choose_connection`.\n\n" +
      "**`credential-proxy:call`** (yours and those shared into the space):\n\n" +
      "- enforced org default: a named id outside its set is `400 connection_not_in_org_default`;\n" +
      "- a named id: used when it is a candidate, else `404 credential_not_found`;\n" +
      "- nothing named, with an org default: its single connection; several are `409 must_choose_connection` (name one; a non-enforced default also accepts any candidate);\n" +
      "- nothing named, no default: your single connection; several, or only shared ones, are `409 must_choose_connection`; no candidate is 404.\n\n" +
      "With nothing named, every member of a default is checked first: one out of your reach is `409 pinned_connection_unavailable`, one needing reconnection `409 needs_reconnection`. Using any connection that needs reconnection is also `409 needs_reconnection`.",
    schema: { type: "string", format: "uuid" },
  },
] as const;

const proxyResponses = {
  "200": {
    description:
      "The upstream's response: status, headers and body, except `Set-Cookie`, which stays in the server-side jar of the `X-Session-Id` and is replayed on later calls. A buffered response cut at the size limit carries `X-Truncated: true`; one streamed with `X-Stream-Response: 1` never does. Other upstream statuses are relayed the same way (`default`).",
    headers: {
      ...PROXY_STATUS_HEADER,
      "X-Truncated": {
        description:
          "Set to `true` when the buffered upstream body was truncated to " +
          "`CREDENTIAL_PROXY_LIMITS.max_response_bytes`. Absent on streamed responses.",
        schema: { type: "string", enum: ["true"] },
      },
    },
    content: { "*/*": {} },
  },
  "400": {
    description:
      "- Missing or malformed control header.\n" +
      "- `invalid_request`: a header you sent is not a valid HTTP value (`detail` names it), or the declared `Content-Length` exceeds `CREDENTIAL_PROXY_LIMITS.max_request_bytes` (10 MiB by default).\n" +
      "- A finished `X-Run-Id` run.\n" +
      "- `connection_not_in_run`: `X-Connection-Id` is not one the run bound.\n" +
      "- `connection_not_in_org_default`: outside a run, it is outside the enforced org default.\n" +
      "- `unresolved_placeholder`: a `{{field}}` the connection does not hold.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "401": {
    description:
      "- The caller's credential was refused: problem body, `WWW-Authenticate` challenge, `Proxy-Status: appstrate; error=proxy_internal_response`.\n" +
      "- The upstream refused the connection's credential: relayed body, `Proxy-Status: appstrate; received-status=401`, no challenge. If refreshing the credential did not fix it, `X-Appstrate-Credential-Status` says what happens to the connection. A streamed upload cannot be sent again by the proxy: with `X-Auth-Refreshed: true` the credential was refreshed, so repeat the call.",
    headers: {
      ...PROXY_STATUS_HEADER,
      "X-Appstrate-Credential-Status": {
        description:
          "Set by the platform (never relayed from the upstream) on a relayed 401 after a " +
          "forced refresh that left the rejected credential in place. An RFC 8941 Item: " +
          "`in_use; cause=<cause>[; failures=<n>; max-failures=<max>]` — the credential stays " +
          "in use, and `failures` counts this rejection toward `INTEGRATION_REFRESH_MAX_FAILURES` " +
          "when it was counted — or `needs_reconnection; cause=<cause>` — the connection is now " +
          "flagged `needs_reconnection` and its owner must reconnect it. `cause` is the credential-failure vocabulary " +
          "(`refresh_token_revoked`, `unrefreshable`, `upstream_transient`, …). Absent: no " +
          "refresh verdict, the upstream refused the request itself.",
        schema: {
          type: "string",
          pattern:
            "^(in_use; cause=[a-z_]+(; failures=[0-9]+; max-failures=[0-9]+)?|needs_reconnection; cause=[a-z_]+)$",
        },
      },
      "X-Auth-Refreshed": {
        description:
          "`true` on a 401 to a streamed upload when the credential was refreshed: repeat the call. Absent otherwise (see `X-Appstrate-Credential-Status`).",
        schema: { type: "string", enum: ["true"] },
      },
    },
    content: {
      "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
    },
  },
  "403": {
    description:
      "**Refusals.**\n\n" +
      "- `unauthorized_target`: the URL has userinfo or is outside `authorized_uris` (a redirect too, on a call that places a credential value), or the connection cannot render that list.\n" +
      "- `blocked_target`: it resolves to a blocked network range.\n" +
      "- `credential_exfiltration_refused`: the call carries a credential and `authorized_uris` does not name its hosts closely enough (empty, open host, or a wildcard wider than one registrable domain); the message names the host to list.\n" +
      "- `call_permission_required`: outside a run, an enforced org default applies and you only hold `credential-proxy:call-own`.\n" +
      "- `credential_proxy_closed`: outside a run, the space closed the proxy.\n" +
      "- `tool_blocked_in_space`: the space or organization blocked this auth's `api_call` tool (or `api_upload`, for a streamed upload).\n" +
      "- `remote_mcp_endpoint_not_proxied`: the target is the remote MCP endpoint (for SSE, its whole origin): call its tools instead. A redirect onto it is `unauthorized_target`.\n" +
      '- `api_access_refused`: with `X-Run-Id`, the agent limits `api_call` (`integrations_configuration.<id>._meta["dev.appstrate/api"]`) and the method, URL, method or URL override header, or `_method` key is outside that limit; the message says what is allowed.\n' +
      "- `forbidden`: missing permission, cookie session, session id of another caller, or a run that is not yours to execute.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "404": {
    description:
      "- `credential_not_found`: the `X-Run-Id` run bound no connection; or, outside a run, you can use none here, or `X-Connection-Id` names none you can use (same answer for another member's connection and for an unknown id); or the integration has no published version.\n" +
      "- `not_found`: `X-Run-Id` names no run of this space, or the integration is not active here.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "409": {
    description:
      "- `must_choose_connection`: several candidates (or only shared ones) and no `X-Connection-Id`; see that header. `errors[0].candidate_connections` lists what you may name, with `label`, `account_id`, `owned_by_actor`, `needs_reconnection`.\n" +
      "- `needs_reconnection`: the connection's owner must reconnect it.\n" +
      "- `pinned_connection_unavailable`: outside a run, a member of the org default is out of your reach; `errors[0].source` is `org_default_enforced` or `org_default`.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "413": {
    description:
      "The request body exceeds the instance's limit (`API_BODY_LIMIT_BYTES`, 10 MiB by default), or a streamed upload exceeds 100 MB.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "429": { $ref: "#/components/responses/RateLimited" },
  "500": {
    description:
      "`session_store_unavailable` — the upstream WAS called and answered, but the cookies it " +
      "set could not be saved to the session's server-side jar, so its response is withheld " +
      "and later calls of the session would miss them. Not a `503`: the call took effect " +
      "upstream, so a blind retry repeats it (`Proxy-Status` error `proxy_internal_error`). " +
      "`internal_error` — an unexpected failure of the proxy itself.",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "502": {
    description:
      "`upstream_unresolvable` — the target's host has no DNS answer (`Proxy-Status` error " +
      "`dns_error`); `upstream_unreachable` — the connection to it failed, or the relayed " +
      "body broke off after its headers (`destination_unavailable`); `credential_unusable` — " +
      "a value of the connection cannot be sent where the call places it: a header it is " +
      "substituted or injected into would not be a valid HTTP field value, or a `{{field}}` " +
      "of the target, a header or the body takes a value its place cannot carry (or leaves a " +
      "path segment empty). Nothing was sent; the detail names the header or the " +
      "`{{field}}`, never the value (`proxy_configuration_error`).",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "503": {
    description:
      "`encryption_key_unavailable` — the connection's stored credential is encrypted under a " +
      "key id missing from the platform's keyring. Operator configuration: nothing was sent, " +
      "the connection is not flagged, and the call succeeds once the key is restored " +
      "(`Proxy-Status` error `proxy_configuration_error`).",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  "504": {
    description:
      "`upstream_timeout` — the upstream did not answer, or did not finish a buffered body, " +
      "within the 30 s deadline (`Proxy-Status` error `http_response_timeout`).",
    headers: PROXY_STATUS_HEADER,
    content: problemContent,
  },
  default: {
    description:
      "An upstream response relayed with its headers and body, at the upstream's own status (a " +
      "status listed above included) or as a 502 when that is outside 200-599, marked " +
      "`Proxy-Status: appstrate; " +
      "received-status=<n>` — which is how a caller tells it from the proxy's own problem " +
      "document. `Set-Cookie` is never relayed.",
    headers: PROXY_STATUS_HEADER,
    content: { "*/*": {} },
  },
} as const;

const proxyRequestBody = {
  required: false,
  description:
    "Forwarded as-is to the upstream. Optional placeholder substitution via `X-Substitute-Body`.",
  content: { "*/*": {} },
} as const;

type ProxyVerb = "get" | "post" | "put" | "patch" | "delete";

function makeProxyOperation(verb: ProxyVerb) {
  const summaries: Record<ProxyVerb, string> = {
    get: "Proxy a GET request to an integration with server-side credential injection",
    post: "Proxy a POST request to an integration with server-side credential injection",
    put: "Proxy a PUT request to an integration with server-side credential injection",
    patch: "Proxy a PATCH request to an integration with server-side credential injection",
    delete: "Proxy a DELETE request to an integration with server-side credential injection",
  };
  const operationIds: Record<ProxyVerb, string> = {
    get: "credentialProxyGet",
    post: "credentialProxyPost",
    put: "credentialProxyPut",
    patch: "credentialProxyPatch",
    delete: "credentialProxyDelete",
  };

  const op: Record<string, unknown> = {
    operationId: operationIds[verb],
    tags: ["Credential Proxy"],
    summary: summaries[verb],
    description: proxySharedDescription,
    security: [{ bearerApiKey: [] }, { bearerJwt: [] }],
    parameters: proxyParameters,
    responses: proxyResponses,
  };

  // GET and DELETE conventionally carry no body — skip requestBody to keep the
  // OpenAPI lint clean and reflect HTTP semantics.
  if (verb === "post" || verb === "put" || verb === "patch") {
    op.requestBody = proxyRequestBody;
  }

  return op;
}

/** One connection `GET /api/credential-proxy/connections` lists. */
const connectionOutsideRunSchema = {
  type: "object",
  required: [
    "integration_package_id",
    "connection_id",
    "label",
    "owned_by_actor",
    "auth_key",
    "scopes_granted",
    "authorized_uris",
    "allow_all_uris",
    "needs_reconnection",
    "call_permission_required",
  ],
  properties: {
    integration_package_id: {
      type: "string",
      description: "Integration package id: the `X-Integration-Id` of a call.",
    },
    connection_id: {
      type: "string",
      format: "uuid",
      description: "The `X-Connection-Id` that names this connection.",
    },
    label: { type: "string" },
    owned_by_actor: {
      type: "boolean",
      description:
        "True when the connection is the caller's own, false when another member shared it in " +
        "the space: listed for a caller holding `credential-proxy:call`, and used " +
        "when named or designated by an org default.",
    },
    auth_key: { type: "string", description: "The manifest auth the connection is on." },
    scopes_granted: { type: "array", items: { type: "string" } },
    authorized_uris: {
      type: "array",
      items: { type: "string" },
      description:
        "The auth's `authorized_uris`: what `X-Target` and every redirect hop are matched " +
        "against. A literal entry is given as is, an entry templated on a connection variable " +
        "(`{$variable.<name>}`) rendered for this connection, or omitted when the connection " +
        "does not render it. An entry templated on a credential field (`{$credential.<field>}`) " +
        "is given as the manifest declares it, never rendered: the proxy resolves it " +
        "server-side from the stored credential, whose values this list never carries. To " +
        "call such a target, write `{{<field>}}` in `X-Target` where the entry has " +
        "`{$credential.<field>}`: `{{webhook_url}}` for an entry that is " +
        "`{$credential.webhook_url}` alone (the field holds the whole URL), " +
        "`https://{{host}}/v1/items` for `https://{$credential.host}/**`.",
    },
    allow_all_uris: {
      type: "boolean",
      description:
        "The auth sets `allow_all_uris`. Ignored on a call that places a `{{credential_field}}`: " +
        "see `X-Target`.",
    },
    needs_reconnection: {
      type: "boolean",
      description: "A call binding it answers `409 needs_reconnection` until it is reconnected.",
    },
    call_permission_required: {
      type: "boolean",
      description:
        "An enforced org default governs the integration in this space and the caller holds " +
        "no `credential-proxy:call`: their call without `X-Run-Id` answers " +
        "`403 call_permission_required`, this connection named or not.",
    },
  },
} as const;

/** An integration without a usable connection, as `GET /api/credential-proxy/tools` lists it. */
const notReadyIntegrationSchema = {
  type: "object",
  required: ["integration_package_id", "display_name", "proxy_connection"],
  additionalProperties: false,
  properties: {
    integration_package_id: {
      type: "string",
      description: "Integration package id: the `X-Integration-Id` of a call.",
    },
    display_name: { type: "string" },
    proxy_connection: {
      type: "object",
      required: ["status", "imposed"],
      additionalProperties: false,
      description:
        "What a call naming no connection gets for this caller, as the integration detail's " +
        "`proxy_connection` states it, judged against the latest published version: one of " +
        "`none`, `needs_reconnection`, `not_permitted`, `default_unavailable`, `unusable` " +
        "(`proxy_closed` never: a closed space refuses the listing itself; nor `not_published`: only integrations with a published version are listed).",
      properties: proxyConnectionVerdictProperties,
    },
    refusal: {
      $ref: "#/components/schemas/ResolutionFieldError",
      description:
        "Present when the verdict is a refusal the selection describes: the `not_connected` " +
        "item of `none` (with the `auth_key` and `required_scopes` a connect flow targets), " +
        "else the first item of the refusal (`needs_reconnection`, " +
        "`pinned_connection_unavailable`…). Absent on `not_permitted`.",
    },
  },
} as const;

/** The 403 every route of the proxy outside a run answers on its access rule. */
const PROXY_FORBIDDEN =
  "`forbidden` — the principal holds neither `credential-proxy:call-own` nor " +
  "`credential-proxy:call`";
const BEARER_ONLY_FORBIDDEN =
  ", or authenticates with a session cookie or another credential the bearer-only proxy " +
  "refuses (the one a run or a chat message calls the platform with included)";
const PROXY_CLOSED = "`credential_proxy_closed` — the space's `credential_proxy_open` is `false`";

/**
 * A remote MCP server failing an operation: the `refusal` of an `unlisted` entry and the 422 and
 * 502 of `tools/call`, with the members of `upstream_credential_rejected`,
 * `upstream_authentication_required`, `upstream_connection_required`, `upstream_invalid_params`
 * and `upstream_mcp_error`.
 */
const upstreamMcpProblemSchema = {
  allOf: [
    { $ref: "#/components/schemas/ProblemDetail" },
    {
      type: "object",
      properties: {
        upstream_status: {
          type: "integer",
          enum: [401, 403],
          description:
            "`upstream_credential_rejected`, `upstream_authentication_required` and " +
            "`upstream_connection_required` (502): the server's HTTP status.",
        },
        required_scopes: {
          type: "array",
          items: { type: "string" },
          maxItems: MAX_REQUIRED_SCOPES,
          description:
            "`upstream_credential_rejected`, when the server's `WWW-Authenticate` challenge " +
            "(401, or 403 `insufficient_scope`) names the OAuth scopes it asks for: the scopes " +
            "to reconnect with.",
        },
        connection_id: {
          type: "string",
          format: "uuid",
          description:
            "`upstream_credential_rejected`: the connection whose credential the server refused. " +
            "With `required_scopes`, what a reconnect in place targets (`initiateIntegrationConnect` " +
            "with this `connection_id` and those `scopes`).",
        },
        credential: {
          type: "object",
          required: ["status", "cause", "detail"],
          additionalProperties: false,
          description:
            "`upstream_credential_rejected`, when the proxy's forced refresh judged the " +
            "rejection (`X-Appstrate-Credential-Status` on `/proxy`): `needs_reconnection` — the " +
            "connection is now flagged and its owner must reconnect it; `in_use` — it stays in " +
            "use, `failures` counting this rejection toward the flag when it was counted.",
          properties: {
            status: { type: "string", enum: ["in_use", "needs_reconnection"] },
            cause: { type: "string" },
            detail: { type: "string" },
            failures: { type: "integer" },
            max_failures: { type: "integer" },
          },
        },
        mcp_error: {
          type: "object",
          required: ["code", "message"],
          additionalProperties: false,
          description:
            "`upstream_invalid_params` and `upstream_mcp_error`: the server's JSON-RPC error, its " +
            "message untrusted text cut at 512 characters.",
          properties: { code: { type: "integer" }, message: { type: "string" } },
        },
        listing_failure: {
          type: "string",
          description:
            "`tool_catalog_unavailable`, when known: why the catalog could not be read, the " +
            "proxy's problem code or `timeout`.",
        },
      },
    },
  ],
} as const;

/** One tool `GET /api/credential-proxy/tools` lists. */
const integrationToolSchema = {
  type: "object",
  required: ["name", "kind", "integration_package_id", "description", "connection_ids"],
  additionalProperties: false,
  properties: {
    name: {
      type: "string",
      description:
        "Name of the tool: `{ns}__api_call` (`{ns}__api_call__{auth}` when several auths have one), or `{ns}__{tool}` for a typed tool. `{ns}` comes from the package id (cut at 20 characters, with a hash added when two active integrations would share it). A long `api_call` name has its auth part cut and hashed.\n\n" +
        "`{tool}` is `remote_name` when that gives a valid name of at most 56 characters that cannot be mistaken for `api_call`, `api_upload` or a hashed name. Otherwise it is a cleaned form ending in `_` and 8 hex digits. Two tools still sharing a name are both left out.\n\n" +
        "Names are unique in a space and do not depend on your connections or on the server's other tools.",
    },
    kind: {
      type: "string",
      enum: ["api_call", "remote"],
      description:
        "`api_call`: called through `/api/credential-proxy/proxy` with one of `connection_ids`; " +
        "`remote`: a typed tool of the integration's MCP server, called through " +
        "`/api/credential-proxy/tools/call` by its `remote_name`.",
    },
    integration_package_id: {
      type: "string",
      description: "Integration package id: the `X-Integration-Id` of a call.",
    },
    description: { type: "string" },
    auth_key: {
      type: "string",
      description: "`api_call` only: the auth whose connections it reaches.",
    },
    connection_required: {
      type: "boolean",
      description:
        "`api_call` only: the integration also has connections of another auth, so a call " +
        "names one of `connection_ids` (`X-Connection-Id`).",
    },
    remote_name: {
      type: "string",
      description:
        "`remote` only: the name the server lists the tool by, which `tools/call` takes.",
    },
    title: {
      type: "string",
      description:
        "`remote` only, when the server gives one: the tool's display name (`title`, else " +
        "`annotations.title`), sanitised. Server text, for display only.",
    },
    input_schema: {
      type: "object",
      additionalProperties: true,
      description: "`remote` only: the tool's input schema, sanitised as in a run.",
    },
    output_schema: {
      type: "object",
      additionalProperties: true,
      description:
        "`remote` only, when the server declares one: the schema of the tool's " +
        "`structuredContent`, sanitised as in a run.",
    },
    schema_reduced: {
      type: "array",
      items: extensibleEnum(TOOL_DESCRIPTOR_REDUCTIONS),
      description:
        "`remote` only, when the server's schemas exceeded the size bound: the steps applied, in " +
        "order, so the schemas shown are partial. `output_schema`: dropped; " +
        "`schema_documentation`: documentation keywords (descriptions, titles, examples, " +
        "annotations) stripped from `input_schema`; " +
        "`input_schema`: replaced by an empty object schema, the server validating the arguments.",
    },
    catalog_unreadable: {
      type: "boolean",
      enum: [true],
      description:
        "`remote` only: the server's `tools/list` could not be read, or not within the " +
        "listing's wait (20 s, 5 s when resolving a `name`), so the tool is a declared name, " +
        "without description and with an empty object schema.",
    },
    connection_ids: {
      type: "array",
      items: { type: "string", format: "uuid" },
      description:
        "The listing's `connections` the tool reaches, by `connection_id`; empty for a tool of an integration that declares no `auths` (AFPS §7.2), which binds no connection.",
    },
    missing_scopes: {
      type: "object",
      additionalProperties: { type: "array", items: { type: "string" } },
      description:
        "`remote` only, when one of its connections lacks some: per `connection_id`, the scopes " +
        "the tool's `tools_policy` entry requires on that connection's auth that it lacks; a " +
        "call with it answers `409 insufficient_scopes`.",
    },
  },
} as const;

export const credentialProxyPaths = {
  "/api/credential-proxy/connections": {
    get: {
      operationId: "listCredentialProxyConnections",
      tags: ["Credential Proxy"],
      summary: "List the connections the caller can call outside a run",
      description:
        "Lists the connections that a call to `/api/credential-proxy/proxy` without `X-Run-Id` can use, for this caller in this space. Only integrations active here with a published version.\n\n" +
        "- With `credential-proxy:call-own` alone: your own connections.\n" +
        "- With `credential-proxy:call`: also those shared into the space (see `owned_by_actor`). Under an enforced org default, only that default's connections.\n\n" +
        "Grouped by integration, oldest first. A shared connection is used only when named with `X-Connection-Id` or set by an org default. `needs_reconnection` and `call_permission_required` say what a call naming that entry would answer. A call naming none follows the rules of `X-Connection-Id`.\n\n" +
        "Needs one of the two permissions. A space with `credential_proxy_open: false` answers `403 credential_proxy_closed`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
      ],
      responses: {
        "200": {
          description: "The connections the caller can call outside a run",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["object", "data", "hasMore"],
                properties: {
                  object: { type: "string", enum: ["list"] },
                  data: { type: "array", items: connectionOutsideRunSchema },
                  hasMore: { type: "boolean" },
                },
              },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description: `${PROXY_FORBIDDEN}; ${PROXY_CLOSED}.`,
          content: {
            "application/problem+json": { schema: { $ref: "#/components/schemas/ProblemDetail" } },
          },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/credential-proxy/tools": {
    get: {
      operationId: "listIntegrationTools",
      tags: ["Credential Proxy"],
      summary: "List the tools the caller can call outside a run",
      description:
        "Lists every tool you can call in this space outside a run.\n\n" +
        "- `api_call` tools, for each auth with a connection you can use; called through `/api/credential-proxy/proxy`.\n" +
        "- Typed tools of remote MCP integrations; called through `/api/credential-proxy/tools/call`. These are the integration's catalog (`tools_policy` keys, or all the server lists when `allow_undeclared_tools` is `true`), without hidden tools and the connect tool.\n\n" +
        "**Connections.** A remote server is read with the connection the proxy would select, or `connection_id`. Where a choice is needed, your first own connection is used. An integration without `auths` needs none (`connection_ids: []`).\n\n" +
        "**Side effects.** Reading a server's list sends the credential and is journaled: a refused credential can flag the connection `needs_reconnection`. Lists read with a connection are cached for 5 minutes.\n\n" +
        "**Limits.** At most 500 tools and 512 KiB of descriptors per server. The request waits 20 s for all servers (5 s with `name`); one not read in time is in `unreachable`, and a later listing may have it.\n\n" +
        "**Other fields.** `not_ready`: integrations with tools but no usable connection (with `X-Appstrate-Connect-Offers: 1`, what connecting can fix has a `connect_url`). `unlisted`: servers the proxy or the server refused to list, with the refusal. A `name` that only an unread list could hold appears there as `503 tool_catalog_unavailable`.\n\n" +
        "Needs `credential-proxy:call-own` or `credential-proxy:call`. A space with `credential_proxy_open: false` answers `403 credential_proxy_closed`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/ConnectOffers" },
        {
          name: "integration_package_id",
          in: "query",
          required: false,
          description:
            "Lists the tools of this integration alone (`@scope/name`); `404` when it is not " +
            "active in the space.",
          schema: { type: "string", minLength: 1 },
        },
        {
          name: "name",
          in: "query",
          required: false,
          description:
            "Resolves the tool of this name alone, waiting 5 s at most for its server: an " +
            "`api_call` tool lists no server, and only the remote integration whose namespace " +
            "starts the name is listed. `not_ready` is then empty.",
          schema: { type: "string", minLength: 1 },
        },
        {
          name: "connection_id",
          in: "query",
          required: false,
          description:
            "The connection the server of the integration it belongs to is listed with, as " +
            "`X-Connection-Id` names one on `/api/credential-proxy/proxy`.",
          schema: { type: "string", format: "uuid" },
        },
        {
          name: "catalogs",
          in: "query",
          required: false,
          description:
            "`live` (the default) reads a remote catalog the cache does not hold from its " +
            "server, as described above. `cached` reads the cache alone: a catalog not in it is " +
            "not listed, so no server is contacted, no credential sent and no call journaled; its " +
            "declared tools are listed `catalog_unreadable`, and the integration in `uncached`.",
          schema: { type: "string", enum: ["live", "cached"] },
        },
      ],
      responses: {
        "200": {
          description:
            "The tools, sorted by integration, `api_call` tools first within one; a remote " +
            "integration's typed tools follow in the order its server's `tools/list` gives them, " +
            "or, when the server could not be listed in time (`catalog_unreadable`), its declared names " +
            "in no guaranteed order. A server the proxy refused to list is an entry of " +
            "`unlisted`, never an error status.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: [
                  "tools",
                  "integrations",
                  "connections",
                  "not_ready",
                  "unlisted",
                  "truncated_catalogs",
                  "uncached",
                  "unreachable",
                  "pending_approval",
                  "unpublished",
                ],
                additionalProperties: false,
                properties: {
                  tools: { type: "array", items: integrationToolSchema },
                  integrations: {
                    type: "array",
                    description:
                      "The integrations of `tools`, each once: how a client names and draws them.",
                    items: {
                      type: "object",
                      required: ["integration_package_id", "display_name"],
                      additionalProperties: false,
                      properties: {
                        integration_package_id: { type: "string" },
                        display_name: { type: "string", minLength: 1 },
                        icon: {
                          type: "string",
                          description: "Its manifest icon: an Iconify id or an image URL.",
                        },
                      },
                    },
                  },
                  connections: {
                    type: "array",
                    description: "The connections the tools reach, each once.",
                    items: connectionOutsideRunSchema,
                  },
                  not_ready: { type: "array", items: notReadyIntegrationSchema },
                  unlisted: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["integration_package_id", "refusal"],
                      additionalProperties: false,
                      properties: {
                        integration_package_id: { type: "string" },
                        refusal: upstreamMcpProblemSchema,
                      },
                    },
                  },
                  truncated_catalogs: {
                    type: "array",
                    description:
                      "The remote integrations whose catalog was read incomplete: the server " +
                      "lists more tools than are read (500 at most over 20 pages, and 512 KiB " +
                      "of descriptors), and a tool it lists after those is not offered. Empty " +
                      "when `name` is given.",
                    items: {
                      type: "object",
                      required: ["integration_package_id", "listed_tools"],
                      additionalProperties: false,
                      properties: {
                        integration_package_id: { type: "string" },
                        listed_tools: {
                          type: "integer",
                          minimum: 0,
                          description: "The tools read: the first ones the server lists.",
                        },
                      },
                    },
                  },
                  uncached: {
                    type: "array",
                    description:
                      "With `catalogs=cached`: the remote integrations whose catalog the cache " +
                      "did not hold, listed by their declared tools. Empty otherwise.",
                    items: { type: "string" },
                  },
                  unreachable: {
                    type: "array",
                    description:
                      "The remote integrations whose server did not answer the listing: only " +
                      "the tools their manifest declares are listed (`catalog_unreadable`), none " +
                      "when it declares none. A refusal of the proxy is an entry of `unlisted` " +
                      "instead, and a cold catalog under `catalogs=cached` one of `uncached`. " +
                      "Empty when `name` is given.",
                    items: {
                      type: "object",
                      required: ["integration_package_id"],
                      additionalProperties: false,
                      properties: {
                        integration_package_id: { type: "string" },
                        listing_failure: {
                          type: "string",
                          description:
                            "Why, when known: the proxy's problem code (`upstream_unreachable`, " +
                            "`upstream_unresolvable`, …) or `timeout`.",
                        },
                      },
                    },
                  },
                  pending_approval: {
                    type: "array",
                    description:
                      "The remote integrations whose server lists tools the space has yet to " +
                      "approve: an undeclared tool of an integration that does not set " +
                      "`allow_undeclared_tools`, or one whose listed definition no approval " +
                      "covers. They are not in `tools`. Hidden tools, the platform's own and " +
                      "those the space blocked are not counted. Empty when `name` is given.",
                    items: {
                      type: "object",
                      required: ["integration_package_id", "tools"],
                      additionalProperties: false,
                      properties: {
                        integration_package_id: { type: "string" },
                        tools: {
                          type: "integer",
                          minimum: 1,
                          description: "How many such tools the server lists.",
                        },
                      },
                    },
                  },
                  unpublished: {
                    type: "array",
                    description:
                      "The integrations active in the space (the one `integration_package_id` " +
                      "names, when given) with no published version that resolves: a call " +
                      "outside a run reaches none of their tools. Sorted by id. Empty when " +
                      "`name` is given.",
                    items: { type: "string" },
                  },
                },
              },
            },
          },
        },
        "400": {
          description:
            "`invalid_request` — an unknown query parameter, an empty `integration_package_id` " +
            "or `name`, or a `connection_id` that is not a uuid (`param` names it).",
          content: problemContent,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description:
            `${PROXY_FORBIDDEN}${BEARER_ONLY_FORBIDDEN}; ${PROXY_CLOSED}, whatever the caller's ` +
            "role. No `Proxy-Status`: " +
            "nothing is relayed on this route.",
          content: problemContent,
        },
        "404": {
          description:
            "`not_found` — `integration_package_id` names an integration that is not active in " +
            "this space. Without it, an inactive integration is left out of the listing.",
          content: problemContent,
        },
        "429": { $ref: "#/components/responses/RateLimited" },
      },
    },
  },
  "/api/credential-proxy/tools/call": {
    post: {
      operationId: "callRemoteIntegrationTool",
      tags: ["Credential Proxy"],
      summary: "Call a typed tool of a remote MCP integration",
      description:
        "Calls one typed tool of an integration's remote MCP server, outside a run. `name` is the tool's `remote_name` in `GET /api/credential-proxy/tools`; a tool outside the integration's catalog is 404 and nothing is sent.\n\n" +
        "The connection is chosen as on `/api/credential-proxy/proxy` without `X-Run-Id`, against the latest published version. The server validates the arguments. Its result is returned without reserved `_meta` keys (`dev.appstrate`, `mcp` and `modelcontextprotocol` prefixes); a tool error is a result with `isError: true`. The call is journaled once anything was sent.\n\n" +
        "**Calls without a connection** (the same network restrictions apply):\n\n" +
        "- An integration with no `auths`: a `connection_id` is refused, and a server asking for credentials gives `502 upstream_authentication_required`.\n" +
        "- An optional connection with none usable: such a request gives `502 upstream_connection_required`.\n\n" +
        "Needs `credential-proxy:call-own` or `credential-proxy:call`; `403 credential_proxy_closed` when the space closed the proxy. Refusals of the proxy, network faults and server errors carry `Proxy-Status`.",
      parameters: [
        { $ref: "#/components/parameters/XOrgId" },
        { $ref: "#/components/parameters/XSpaceId" },
        { $ref: "#/components/parameters/ConnectOffers" },
      ],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              required: ["integration_package_id", "name"],
              additionalProperties: false,
              properties: {
                integration_package_id: {
                  type: "string",
                  minLength: 1,
                  description: "Integration package id (`@scope/name`).",
                },
                connection_id: {
                  type: "string",
                  format: "uuid",
                  description:
                    "The connection to call with; omitted, the proxy's selection (`X-Connection-Id` semantics). Refused for an integration declaring no `auths`: call it without `connection_id`.",
                },
                name: {
                  type: "string",
                  minLength: 1,
                  description: "The tool's name, as the server lists it.",
                },
                arguments: {
                  type: "object",
                  additionalProperties: true,
                  description: "The tool's arguments, following its `input_schema`.",
                },
              },
            },
          },
        },
      },
      responses: {
        "200": {
          description: "The server's result.",
          headers: STD_RESPONSE_HEADERS,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["result"],
                properties: {
                  result: {
                    type: "object",
                    additionalProperties: true,
                    description:
                      "An MCP `CallToolResult` (`content`, optional `structuredContent` and `isError`).",
                  },
                },
              },
            },
          },
        },
        "400": {
          description:
            "`invalid_request` — the body is not valid JSON; `validation_failed` — it is not the " +
            "schema's object (a missing or empty `integration_package_id` or `name`, a " +
            "`connection_id` that is not a uuid, `arguments` that is not an object, an unknown " +
            "field); `connection_not_in_org_default` — an " +
            "enforced org default governs the integration and `connection_id` names a connection " +
            "outside its set (a holder of `credential-proxy:call`); the proxy's refusals of an " +
            "exchange before it is sent: `unresolved_placeholder` — the server URL holds a " +
            "placeholder no credential field fills, `invalid_request` — it is otherwise not a " +
            "request the proxy can send.",
          content: problemContent,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "403": {
          description:
            "**Refusals.**\n\n" +
            `- ${PROXY_FORBIDDEN}${BEARER_ONLY_FORBIDDEN}.\n` +
            `- ${PROXY_CLOSED}, whatever the caller's role.\n` +
            "- `call_permission_required`: an enforced org default applies and you only hold `credential-proxy:call-own`.\n" +
            "- `unauthorized_target`, `blocked_target`, `credential_exfiltration_refused`: the server URL is refused and nothing is sent. `blocked_target` can also refuse a redirect after the first request and, for an integration without `auths`, plain `http` to an untrusted host.\n" +
            "- `tool_blocked_in_space`: the space or organization blocked the tool.",
          headers: PROXY_STATUS_HEADER,
          content: problemContent,
        },
        "404": {
          description:
            "`not_found` — the integration is not active in this space, has no published version, " +
            "or its catalog offers no tool of that `name` (hidden, the connect tool, an " +
            "`api_call` tool, or undeclared while `allow_undeclared_tools` is not `true` and the " +
            "organization approved none of its definitions), before any exchange; `credential_not_found` — no connection the caller reaches, or " +
            "`connection_id` names nothing the caller reaches (the same body whether it is " +
            "another member's connection out of reach or no connection at all), or " +
            "`connection_id` is passed for an integration that declares no authentication " +
            "(call it without `connection_id`).",
          content: problemContent,
        },
        "409": {
          description:
            "No connection can be used for this tool, or the tool is not approved. Nothing is sent.\n\n" +
            "- `must_choose_connection`: retry with a `connection_id` from `errors[0].candidate_connections` (each with its `missing_scopes`).\n" +
            "- `needs_reconnection`, `pinned_connection_unavailable`.\n" +
            "- `required_integration_unbound` (empty enforced org default) or `connection_set_too_large`.\n" +
            "- `insufficient_scopes`: the connection lacks scopes the tool needs (`errors[0]`: `missing_scopes`, `required_scopes`, `auth_key`, `connection_id`, `owned_by_actor`, `remedy`).\n" +
            "- `tool_definition_not_approved`: the tool needs approval, and the server lists an unapproved definition, no longer lists it, or cut its list before it (`detail` says which). Review it in the integration's settings.\n\n" +
            "With `X-Appstrate-Connect-Offers: 1` and `integrations:connect`, what connecting can fix has a `connect_url` (never `insufficient_scopes`).",
          content: problemContent,
        },
        "422": {
          description:
            "`integration_not_remote` — the integration is not backed by a remote MCP server; " +
            "`sync_transport_unsupported` — its server uses the SSE transport, only Streamable " +
            "HTTP is called; `remote_url_unrenderable` — its server URL is built from the connection's " +
            "variables and they do not render it; `upstream_invalid_params` — the server answered " +
            "the `tools/call` JSON-RPC error -32602 (Invalid params): it refused the arguments or " +
            "the tool name (`mcp_error: { code, message }`, its message untrusted text; " +
            "`Proxy-Status: appstrate; error=http_request_error; received-status=<status>`, the " +
            "HTTP status it came in).",
          headers: PROXY_STATUS_HEADER,
          content: { "application/problem+json": { schema: upstreamMcpProblemSchema } },
        },
        "429": { $ref: "#/components/responses/RateLimited" },
        "502": {
          description:
            "- `bad_gateway`: the server failed the exchange or gave no final result (`detail` says which).\n" +
            "- `upstream_authentication_required`: it asked for a credential (`upstream_status` 401, or 403 `insufficient_scope`), but the integration declares no `auths`: declare them.\n" +
            "- `upstream_connection_required`: the same, for an optional connection with none usable: connect an account (`errors[0]`, with a `connect_url` under `X-Appstrate-Connect-Offers: 1`).\n" +
            "- `upstream_credential_rejected`: it refused the connection's credential. `credential.status`, when present, is `needs_reconnection` or `in_use`.\n" +
            "- `upstream_mcp_error`: a JSON-RPC error other than invalid params on the call (`mcp_error`, untrusted text). For `-32042`, `detail` names a page to open, which Appstrate has not checked.\n" +
            "- `upstream_response_too_large`: the tool ran, but its answer exceeds the limit (2 MiB, or a lower `max_response_bytes`).\n" +
            "- `upstream_unresolvable`, `upstream_unreachable`, `credential_unusable`: as on `/proxy`.",
          headers: PROXY_STATUS_HEADER,
          content: { "application/problem+json": { schema: upstreamMcpProblemSchema } },
        },
        "503": {
          description:
            "`encryption_key_unavailable` — the connection's stored credential is encrypted under " +
            "a key id missing from the platform's keyring; nothing was sent (`Proxy-Status` error " +
            "`proxy_configuration_error`); `tool_catalog_unavailable` — the server's catalog could " +
            "not be read to judge a tool holding an approval, nothing was sent; retry once a " +
            "listing reads it.",
          headers: PROXY_STATUS_HEADER,
          content: problemContent,
        },
        "504": {
          description:
            "`upstream_timeout` — the MCP server did not answer within the call's 45 s deadline, " +
            "the tool may have run " +
            "(`Proxy-Status` error `http_response_timeout`).",
          headers: PROXY_STATUS_HEADER,
          content: problemContent,
        },
      },
    },
  },
  "/api/credential-proxy/proxy": {
    get: makeProxyOperation("get"),
    post: makeProxyOperation("post"),
    put: makeProxyOperation("put"),
    patch: makeProxyOperation("patch"),
    delete: makeProxyOperation("delete"),
  },
} as const;
