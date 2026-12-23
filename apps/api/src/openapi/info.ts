// SPDX-License-Identifier: Apache-2.0

/**
 * OpenAPI info, servers, security defaults, and tags.
 */
import { MAX_STREAMS_PER_PRINCIPAL, RECONNECT_RETRY_MS } from "../lib/realtime-limits.ts";
export const openApiInfo = {
  openapi: "3.1.0",
  info: {
    title: "Appstrate API",
    version: "1.0.0",
    description:
      "API for Appstrate — an open-source platform for running autonomous AI agents, with a sandboxed workspace (Docker containers or a Firecracker microVM) for the ones that execute code. Manage agents, runs, schedules, providers, API keys, and more.\n\n## Common Response Headers\n\nAll API responses include a `Request-Id` header (`req_` prefix) for tracing. All authenticated responses additionally include an `Appstrate-Version` header with the resolved API version (format: `YYYY-MM-DD`). Rate-limited endpoints return `RateLimit` and `RateLimit-Policy` headers on every response (not just 429). A mutating request (`POST`, `PUT`, `PATCH`, `DELETE`) made with a dashboard session and answered below 400 carries `Appstrate-Echo: request_done` when the platform announced it on the change feed of the caller (`GET /api/realtime/changes`) as a `request_done` frame naming its `Request-Id`, delivered after every change frame its writes caused; a response without the header announces nothing, so a client waits for that frame only when the header is present. The header is produced by a request-level middleware, so it is documented here rather than on each operation.\n\n## Viewing as a role\n\nAn organization owner or administrator can preview the API as a lesser role by sending the `X-View-As` header (grammar, refusal codes and examples: the `X-View-As` parameter, declared on the operations a client derives its permission gates from). **Every authenticated operation that resolves an organization honours it**, not only the ones that declare it: the persona is applied where permissions are resolved, so every subsequent guard, listing and write answers as the previewed role would. It is documented on those few operations rather than on all of them for the same reason `Idempotency-Key` is documented here.\n\nTwo exceptions, both by design. Personal operations that resolve no organization — `/api/profile*`, `/api/me/connections*`, `/api/welcome/*` — accept the header and ignore it: they answer about the person, not about a role in an organization, so there is nothing for a persona to narrow. And the Server-Sent-Events routes (`/api/realtime/*`, `/api/orgs/{orgId}/realtime`) take the persona as the `view_as` QUERY parameter rather than the header, because `EventSource` cannot send headers; the value, the validation and the refusals are identical.\n\nThe persona only ever REMOVES: it is intersected with what the caller really holds, it carries no per-principal grants, and it is refused — never silently ignored — when the credential cannot carry it or the caller is not eligible. The authenticated identity is unchanged; audit rows keep the real actor and record the persona under `after.viewAs`. Responses produced under a validated persona carry `X-View-As-Active: 1`.\n\n## Extensible code lists\n\nA warning, diagnostic or verdict code that the platform may add to (a `warnings[].code`, a run's `integrations_unbound[].code`, an integration's `proxy_connection.status`, …) lists the values it knows today under `x-extensible-enum` instead of `enum`. A new value may appear in any release: accept any string, and handle one you do not know without failing (show the item's `message` when it carries one). Removing a listed value is a breaking change.\n\n## Idempotency\n\n`Idempotency-Key` is honoured **only** on the operations that declare it as a parameter. Sending it anywhere else is refused, not ignored: any other request with an unsafe method (`POST`, `PUT`, `PATCH`, `DELETE`, …) that carries the header is rejected before it reaches the handler with `400` `application/problem+json`, `code: \"idempotency_not_supported\"`. Safe methods (`GET`, `HEAD`, `OPTIONS`) ignore the header — replaying them is already free of effect (RFC 9110 §9.2.1), so there is no guarantee to correct.\n\nThis response is produced by a request-level middleware rather than by any operation, so it is documented here instead of on each of the ~130 operations that can emit it. A client that never sends `Idempotency-Key` outside the operations declaring it will never see it. Do not stamp the header onto every outbound request: on this API that turns a working call into a `400`.\n\nOn the operations that do honour it, a request that executed — a 2xx — is stored for 24h scoped to the organization, the space and the authenticated caller (the member or end-user, the API key or OAuth client, the auth method), so another caller sending the same key gets a new request, never a replay: a repeat by the same caller with the same key and the same method, URL and body re-serves it with `Idempotent-Replayed: true`, under current permissions and without the bearer connect links the `warnings` of a launch carried; the same key with a different method, URL or body is `422` `idempotency_conflict`; a concurrent in-flight duplicate is `409` `idempotency_in_progress`. A refusal (4xx) or failure (5xx) is never stored: the key is released and a retry is judged again.\n\n**Not covered:** `/api/auth/*` (Better Auth) terminates the request chain before this middleware runs. Those endpoints — sign-up/sign-in/sign-out, the device flow, `cli/token`, `cli/revoke`, `organization/*` — neither honour nor refuse the header; they ignore it.",
    contact: {
      name: "Appstrate",
      url: "https://appstrate.dev",
      email: "contact@appstrate.dev",
    },
    license: {
      name: "Apache-2.0",
      url: "https://www.apache.org/licenses/LICENSE-2.0",
    },
  },
  servers: [
    {
      url: "/",
      description: "Current server",
    },
  ],
  security: [{ cookieAuth: [] }, { bearerApiKey: [] }],
  tags: [
    { name: "Auth", description: "Authentication (Better Auth)" },
    { name: "Agents", description: "Agent management" },
    { name: "Runs", description: "Agent runs and logs" },
    {
      name: "Responses",
      description:
        "Saved agents behind the wire format of OpenAI's Responses API, for its official clients: `baseURL` is `<platform>/api` and the key an Appstrate API key. A response is a run, and its id the run's.",
    },
    { name: "Schedules", description: "Cron scheduling" },
    { name: "API Keys", description: "API key management for programmatic access" },
    { name: "Packages", description: "Organization skills, agents, and integration packages" },
    {
      name: "Library",
      description: "Consolidated package catalog across an organization's spaces (UI-oriented).",
    },
    {
      name: "Notifications",
      description: "The recipient's notification feed (the dashboard bell)",
    },
    { name: "Organizations", description: "Organization and member management" },
    { name: "Profile", description: "User profile management" },
    {
      name: "Realtime",
      description:
        "Server-Sent Events (SSE) for real-time updates.\n\n" +
        "**Frames.** Each stream's `text/event-stream` schema declares the named events it can send under the extension `x-sse-events`: each key is an `event:` name, its value a reference to the `Realtime…Event` component holding the JSON Schema of that frame's `data` (one JSON document per frame). A named `ping` frame with empty data is sent on connect and every 30 s; it is a keep-alive and carries no `data` to parse.\n\n" +
        `**Reconnecting.** The first \`ping\` carries a \`retry:\` field, a delay of ${RECONNECT_RETRY_MS.min / 1000} to ${RECONNECT_RETRY_MS.max / 1000} s chosen at random per stream: wait that long before reconnecting once the stream ends, so that the clients of streams ended together do not reconnect together. Nothing is replayed (\`Last-Event-ID\` is ignored): after a reconnection, re-read what the missed frames would have changed.\n\n` +
        "**Why a stream ends.** Besides the client going away, the server ends a stream when the authority it was opened with may have changed: a change of the caller's organization membership or role, of a space membership, role or visibility, of a custom role, of the personal-space default (space and organization streams); the revocation or deletion of the API key, or the sign-out or revocation of the session, it was opened with; the expiry of that credential. It also ends every stream when the server lost its database notifications for a moment, since frames were lost. The reconnection is authorized again, and refused when the credential no longer authenticates.\n\n" +
        `**Limit.** One user (their sessions together) or one API key holds at most ${MAX_STREAMS_PER_PRINCIPAL} open streams at once on one server, the answers of the Responses API that follow a run included; one more is refused with \`429\` \`too_many_streams\` and \`Retry-After\`.`,
    },
    { name: "Invitations", description: "Organization invitation acceptance" },
    { name: "Welcome", description: "Post-invite profile setup" },
    { name: "Health", description: "Health check" },
    { name: "Internal", description: "Sidecar-to-platform internal routes" },
    { name: "Models", description: "LLM model configuration" },
    {
      name: "Model Provider Credentials",
      description: "Connect model providers (API key or OAuth subscription) to an organization",
    },
    {
      name: "Integrations",
      description: "Connect, list and disconnect the third-party services an agent can use",
    },
    { name: "Meta", description: "API documentation and specification" },
    { name: "Spaces", description: "Space management for headless API" },
    {
      name: "Roles",
      description: "Space-role presets and organization-defined custom role bundles",
    },
    {
      name: "Space Packages",
      description: "Activate, configure and deactivate packages in a space",
    },
    { name: "End Users", description: "End-user management for headless API" },
    { name: "Uploads", description: "Direct-upload protocol for agent input files" },
    { name: "Files", description: "Durable file store — inputs and agent outputs" },
    {
      name: "Credential Proxy",
      description:
        "Server-side credential injection outside the sandbox: a remote run's calls, and calls outside a run",
    },
    {
      name: "LLM Proxy",
      description: "Server-side LLM model injection — OpenAI + Anthropic protocol families",
    },
    {
      name: "Admin",
      description: "Platform-admin operator surfaces (storage-deletion outbox, dead letters)",
    },
  ],
} as const;
