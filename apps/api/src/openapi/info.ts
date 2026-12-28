// SPDX-License-Identifier: Apache-2.0

/**
 * OpenAPI info, servers, security defaults, and tags.
 */
import { MAX_STREAMS_PER_PRINCIPAL, RECONNECT_RETRY_MS } from "../lib/realtime-limits.ts";
import { REQUEST_LEVEL_PROBLEMS } from "./request-level-problems.ts";

const description = `The HTTP API of Appstrate, an open-source platform for running autonomous AI agents, with a sandboxed workspace for the ones that execute code. The guides are at https://docs.appstrate.com/api.

## Organization and space

A dashboard session names its organization with \`X-Org-Id\` and, on an operation that takes it, its space with \`X-Space-Id\`. An API key is bound to one space, so it sends neither. A missing header is \`400\` \`invalid_request\`; an organization the caller does not belong to is \`403\`; a space is \`403\` \`not_a_space_member\` when the caller has no role in it, and \`404\` when it is private or does not exist.

## Response headers

- \`Request-Id\` (\`req_\` prefix), on every response: quote it when you report a problem.
- \`Appstrate-Version\`, on every authenticated response: the API version that answered (\`YYYY-MM-DD\`).
- \`RateLimit\` and \`RateLimit-Policy\`, on every response of a rate-limited operation, not only its \`429\`.
- \`X-View-As-Active: 1\`, on a response produced under a role preview.
- \`Appstrate-Echo: request_done\`, on a mutating request made with a dashboard session and answered below 400, when the platform announced it on the caller's change feed (\`GET /api/realtime/changes\`). A \`request_done\` frame naming the \`Request-Id\` then follows every change frame the request caused. Without the header, nothing is announced: wait for no frame.

## Errors any operation can answer

Errors are \`application/problem+json\` ([RFC 9457](https://www.rfc-editor.org/rfc/rfc9457)); an operation whose errors have another shape declares it. The errors below are raised before the operation is reached, or by a failure of the platform. They are listed here once, not on each operation.

| Status | \`code\` | When |
| --- | --- | --- |
${REQUEST_LEVEL_PROBLEMS.map((p) => `| \`${p.status}\` | \`${p.code}\` | ${p.when} |`).join("\n")}

## Extensible code lists

A warning, diagnostic or verdict code that the platform may add to (a \`warnings[].code\`, a run's \`integrations_unbound[].code\`, an integration's \`proxy_connection.status\`) lists the values it knows today under \`x-extensible-enum\` instead of \`enum\`. A new value may appear in any release: accept any string, and handle one you do not know without failing (show the item's \`message\` when it carries one). Removing a listed value is a breaking change.

## Idempotency

An operation honours \`Idempotency-Key\` only when it declares it as a parameter. Any other request with an unsafe method (\`POST\`, \`PUT\`, \`PATCH\`, \`DELETE\`) that carries the header is refused with \`400\` \`idempotency_not_supported\` before it reaches the operation, so do not add the header to every request. Safe methods ignore it. So does \`/api/auth/*\`, which never refuses it either.

On an operation that honours it, a 2xx answer is stored for 24 hours, for this organization, space and caller (the member or end-user, the API key or OAuth client, the authentication method). The same caller repeating the key with the same method, URL and body gets the stored answer again, with \`Idempotent-Replayed: true\`: current permissions apply, and the bearer connect links that the \`warnings\` of a launch carried are left out. Another caller sending the same key gets a new request.

- Same key with a different method, URL or body: \`422\` \`idempotency_conflict\`.
- Same key while the first request is still running: \`409\` \`idempotency_in_progress\`.
- A 4xx or 5xx answer is never stored: the key is released, and a retry is judged again.

## Viewing as a role

An organization owner or administrator can preview the API as a lesser role with the \`X-View-As\` header (grammar and examples: the \`X-View-As\` parameter). Every authenticated operation that resolves an organization honours it, not only the few that declare it: every guard, listing and write then answers as the previewed role would.

The preview only removes rights. It is intersected with what the caller holds, carries no grant of its own, and is refused rather than ignored when it cannot apply. The caller's identity is unchanged: audit rows name the real actor, with the persona under \`after.viewAs\`.

Two exceptions. Operations about the person rather than an organization (\`/api/profile*\`, \`/api/me/connections*\`, \`/api/welcome/*\`) ignore the header. The Server-Sent Events routes (\`/api/realtime/*\`, \`/api/orgs/{orgId}/realtime\`) take the same value in the \`view_as\` query parameter, because \`EventSource\` cannot send headers.`;

export const openApiInfo = {
  openapi: "3.1.0",
  info: {
    title: "Appstrate API",
    version: "1.0.0",
    description,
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
    {
      name: "Spaces",
      description: "The working areas of an organization: their members, packages and settings",
    },
    {
      name: "Roles",
      description: "Space-role presets and organization-defined custom role bundles",
    },
    {
      name: "Space Packages",
      description: "Activate, configure and deactivate packages in a space",
    },
    {
      name: "End Users",
      description:
        "The users of your own product: create them, then act for them with `Appstrate-User`",
    },
    { name: "Uploads", description: "Send a file to give to an agent" },
    { name: "Files", description: "The files agents produce, and those given to them" },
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
