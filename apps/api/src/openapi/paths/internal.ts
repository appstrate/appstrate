// SPDX-License-Identifier: Apache-2.0

import { MAX_CONNECTIONS_PER_INTEGRATION } from "@appstrate/core/integration";
import { CREDENTIAL_FAILURE_CAUSES } from "@appstrate/core/sidecar-types";
import { MAX_REQUIRED_SCOPES } from "@appstrate/core/www-authenticate";
import { CREDENTIAL_FAILURE_SENTENCES } from "../../lib/credential-failure.ts";

/** A credential endpoint's `410`/`502`: a problem whose `cause` member says why. */
function credentialFailure(description: string) {
  const causes = CREDENTIAL_FAILURE_CAUSES.map(
    (c) => `- \`${c}\`: ${CREDENTIAL_FAILURE_SENTENCES[c]}.`,
  );
  return {
    description,
    content: {
      "application/problem+json": {
        schema: {
          allOf: [
            { $ref: "#/components/schemas/ProblemDetail" },
            {
              type: "object",
              required: ["cause"],
              properties: {
                cause: {
                  type: "string",
                  enum: [...CREDENTIAL_FAILURE_CAUSES],
                  description: `Why the platform did not hand back a refreshed credential.\n\n${causes.join("\n")}`,
                },
              },
            },
          ],
        },
      },
    },
  };
}

/**
 * The `409` shared by the `/internal/integration-credentials/{scope}/{name}`
 * operations. Module-local const, NOT a `#/components/responses/*` $ref: the same
 * object is serialized at both sites. Same technique as `paths/files.ts`'s
 * `pipelineResponses`.
 *
 * The `/refresh` operation spreads this and EXTENDS the description with one
 * more code that only it can answer (`connect_run_no_refresh`) — the two are
 * therefore no longer byte-identical, deliberately: a shared description that
 * enumerated a code the GET never returns would be worse than a divergent one.
 */
const integrationCredentialsConflict409 = {
  description:
    "The `code` says why:\n\n- `run_definition_gone`: the published version this run executes was deleted while it ran. Publishing that version again restores it.\n- `run_agent_deleted`: the agent itself was deleted while the run was going. Nothing restores it.\n- `integration_auth_undeclared`: the integration version this run froze does not declare the connection's `auth_key` (renamed or removed since the connection was made). The connection is not flagged.\n\nThe platform never falls back to the agent's draft to decide what the run token may reach.",
  content: {
    "application/problem+json": {
      schema: { $ref: "#/components/schemas/ProblemDetail" },
    },
  },
} as const;

/**
 * `connection_id` — the selector every agent run sends to both integration-credentials
 * operations. A run binds a SET of connections to an integration
 * (`runs.resolved_connections`) and the sidecar runs one credentials source per
 * spawn spec, i.e. per connection, so an agent run always names one.
 */
const connectionIdParam = {
  name: "connection_id",
  in: "query",
  required: false,
  description:
    "Which of the connections this run bound to the integration the credentials are for. Required on an agent run: a run binds up to " +
    MAX_CONNECTIONS_PER_INTEGRATION +
    " connections per integration, and an id it did not bind is a `400 connection_not_in_run`.\n\n" +
    "An ephemeral connect run has no bound set: it omits the parameter and always receives the empty payload.",
  schema: { type: "string", format: "uuid" },
} as const;

/** `connection_id` where only an agent run's token is accepted: no connect-run exemption. */
const boundConnectionIdParam = {
  ...connectionIdParam,
  required: true,
  description:
    "The connection this run bound to the integration: a member of `runs.resolved_connections[<integration id>]`. An id the run did not bind is a `400 connection_not_in_run`.",
} as const;

/** `credential_revision`: which stored credential a sidecar report is about. */
const credentialRevisionParam = {
  name: "credential_revision",
  in: "query",
  schema: { type: "string", pattern: "^[0-9a-f]{16}$" },
} as const;

/** The two ways the `connection_id` selector is refused. Shared by every operation taking it. */
const connectionSelector400 = {
  description:
    "The `connection_id` selector is missing, malformed, or names a connection this run did not bind. `invalid_request` — absent or not a uuid; the platform never picks a connection on the caller's behalf. `connection_not_in_run` — a well-formed id that is not in `runs.resolved_connections` for this integration; the run token authorises this run's bound set only.",
  content: {
    "application/problem+json": {
      schema: { $ref: "#/components/schemas/ProblemDetail" },
    },
  },
} as const;

export const internalPaths = {
  "/internal/integration-credentials/{scope}/{name}": {
    get: {
      operationId: "getIntegrationCredentials",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Internal"],
      summary: "Fetch the live HTTP delivery plans of an active integration",
      description:
        "Sidecar-only. Auth via Bearer run token. Returns the live credentials of one connection the run bound to a local integration (`connection_id`): per auth, the upstreams it covers and how to inject the credential (the manifest's `auths.{key}.delivery.http`). OAuth2 tokens within 5 minutes of expiry are refreshed first.\n\nThe integration must be a local one, declared by the run's agent and active in the run's space. Anything else is a `404`, as is a connection the run's actor can no longer reach.\n\nFor an agent run a `200` always carries a usable credential. A state where one was expected and cannot be produced fails instead (`400`, `404`, `409`, `410`, `503`), because the sidecar reads an empty payload as an integration with nothing to inject.\n\nAn ephemeral connect run (a `connect.tool` login, `run_at: \"link\"`) has no run and no agent. It is authorised by the grant its launcher published for one integration, and always receives the empty payload: its job is to create the credential.",
      security: [{ bearerExecToken: [] }],
      parameters: [
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        connectionIdParam,
      ],
      responses: {
        "200": {
          description: "Live delivery plans and the upstreams each auth covers.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/IntegrationCredentialsResponse" },
            },
          },
        },
        "400": connectionSelector400,
        "401": { $ref: "#/components/responses/Unauthorized" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": integrationCredentialsConflict409,
        "410": credentialFailure(
          "`integration_connection_needs_reconnection`: the credential is dead and the integration connection has been flagged `needsReconnection` — on the plain read too when the stored credentials are unreadable. A key id missing from the keyring is NOT a cause: that is the `503`. The sidecar stops retrying and surfaces this to the integration's MCP client as a 401; the run's `metadata.degraded_integrations[]` is stamped so the finished run shows a reconnect banner.",
        ),
        "502": credentialFailure(
          "A proactive OAuth refresh failed; the credential is not refreshed now and may still be valid. The sidecar's listener cooldown backs off and retries on the next 401.",
        ),
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "500": { $ref: "#/components/responses/InternalServerError" },
      },
    },
  },
  "/internal/integration-credentials/{scope}/{name}/refresh": {
    post: {
      operationId: "refreshIntegrationCredentials",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Internal"],
      summary: "Force-refresh OAuth2 credentials for an active integration",
      description:
        "Sidecar-only, for a local integration. Reports that the upstream answered 401 to the named connection's credential. An OAuth2 credential is refreshed whatever its remaining lifetime; one that nothing can refresh counts as a rejection. Same response and same required `connection_id` as the GET.\n\nA report counts only against the credential it names. When `credential_revision` names one the connection no longer holds, the call answers like the GET and nothing is refreshed or counted.\n\nA connection already flagged `needsReconnection` answers `410` without any token exchange. An internal fault that says nothing about the connection (a database error, an inconsistent OAuth client) answers `500` and flags nothing.\n\nAn ephemeral connect run is refused with `409 connect_run_no_refresh`: the platform holds no credential for it yet.",
      security: [{ bearerExecToken: [] }],
      parameters: [
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        boundConnectionIdParam,
        {
          ...credentialRevisionParam,
          required: false,
          description:
            "The `credential_revision` of the credential that was rejected. Omitted only by a caller that holds no credentials payload (a local MCP server reporting a rejected credential it received at spawn); its rejection is then counted against the connection's current credential.",
        },
      ],
      responses: {
        "200": {
          description: "Refreshed delivery plans and the upstreams each auth covers.",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/IntegrationCredentialsResponse" },
            },
          },
        },
        "400": {
          ...connectionSelector400,
          description: `${connectionSelector400.description} A malformed \`credential_revision\` (empty included) is an \`invalid_request\` too.`,
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "409": {
          ...integrationCredentialsConflict409,
          description: `${integrationCredentialsConflict409.description}\n\nThis operation also answers \`connect_run_no_refresh\`: the caller is an ephemeral connect run, which has no stored credential to refresh. The sidecar treats any non-2xx as "do not retry now" and passes the upstream response through.`,
        },
        "410": credentialFailure(
          "`integration_connection_needs_reconnection`: the credential is dead and the connection is flagged `needsReconnection`; the run records the integration as degraded and the sidecar stops retrying. Counted failures flag it at `INTEGRATION_REFRESH_MAX_FAILURES` (an OAuth2 token only once expired past `INTEGRATION_REFRESH_GRACE_SECONDS`).",
        ),
        "502": credentialFailure(
          "Not refreshed now; the connection stays usable. A successful upstream call through a non-OAuth2 connection (journaled with its `credential_revision` on `POST /internal/integration-calls`) or a reconnect resets the count of its rejections.",
        ),
        "503": { $ref: "#/components/responses/EncryptionKeyUnavailable" },
        "500": { $ref: "#/components/responses/InternalServerError" },
      },
    },
  },
  "/internal/integration-calls": {
    post: {
      operationId: "reportIntegrationCalls",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Internal"],
      summary: "Journal the upstream calls a run's sidecar dispatched",
      description:
        "Sidecar-only. Auth via Bearer run token. Records the upstream calls the sidecar sent for the run's local integrations, so they appear in the connection-call log. One record per call that may have reached the upstream, taken from its final attempt. The platform adds the run's organization, space, actor and API key, and `auth_method` `run_token`.\n\nA child run working in another run's sandbox has its calls sent separately, with its own token.\n\nThe whole batch is checked against what the run froze at launch before anything is written. Every record names a local integration the run resolved (else `400 invalid_request`), and a non-null `connection_id` is one the run bound to it (else `400 connection_not_in_run`). One bad record refuses the batch. Switching an integration off or editing the agent mid-run changes nothing here.\n\n`(run_id, call_id)` is unique, so a batch sent twice is stored once and still answers `204`. Text fields take at most 2048 characters and are stored truncated. A run with no actor writes nothing and answers `204`. A run that is no longer `running` is refused with `403`.\n\nA record with `credential_revision` (a 2xx obtained with that credential) also resets a non-OAuth2 connection's count of consecutive upstream rejections. It does not when the connection no longer holds that credential, the actor can no longer reach it, or it is already flagged `needsReconnection`.",
      security: [{ bearerExecToken: [] }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["calls"],
              properties: {
                calls: {
                  type: "array",
                  minItems: 1,
                  maxItems: 100,
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: [
                      "call_id",
                      "called_at",
                      "integration_id",
                      "connection_id",
                      "method",
                      "host",
                      "outcome",
                      "duration_ms",
                    ],
                    properties: {
                      call_id: {
                        type: "string",
                        format: "uuid",
                        description:
                          "The call's identity (a UUIDv7 the sidecar mints); with the run, the key a retried batch is deduplicated on.",
                      },
                      called_at: {
                        type: "string",
                        format: "date-time",
                        description: "When the upstream call started (RFC 3339, with an offset).",
                      },
                      integration_id: {
                        type: "string",
                        minLength: 1,
                        maxLength: 214,
                        description: "The integration's package id (`@scope/name`).",
                      },
                      connection_id: {
                        type: ["string", "null"],
                        format: "uuid",
                        description:
                          "The bound connection the call went through; `null` for an integration that binds none.",
                      },
                      method: {
                        type: "string",
                        maxLength: 2048,
                        pattern: "^[!#$%&'*+.^_`|~0-9A-Za-z-]+$",
                        description:
                          "The request's HTTP method (an RFC 9110 token), `POST` for a local MCP server's `tools/call`. Stored truncated to 16 characters.",
                      },
                      host: {
                        type: ["string", "null"],
                        minLength: 1,
                        maxLength: 2048,
                        description:
                          "The target's host as the caller wrote it, before any credential substitution: a `{{field}}` placeholder stays as written. Stored truncated to 255 characters. `null` for a `tools/call` of a local MCP server with no MITM listener (env- or files-delivery, or no credential), whose upstream requests the sidecar does not see.",
                      },
                      outcome: {
                        type: "string",
                        description:
                          "The upstream's HTTP status (any three digits: some upstreams answer outside 1xx-5xx), or the failure code of a call that was sent and got no response: `unauthorized_target`, `blocked_target`, `upstream_unresolvable`, `upstream_unreachable`, `upstream_timeout`. `cancelled`: the caller stopped the call.",
                      },
                      duration_ms: {
                        type: "integer",
                        minimum: 0,
                        maximum: 2147483647,
                      },
                      tool: {
                        type: "object",
                        additionalProperties: false,
                        description:
                          "Set on a local MCP server's `tools/call`, the one MCP exchange a sidecar journals.",
                        properties: {
                          name: {
                            type: "string",
                            minLength: 1,
                            maxLength: 128,
                            description:
                              "The tool as its server names it, without a NUL character; absent when the name is out of bounds.",
                          },
                          error: {
                            type: "boolean",
                            description:
                              "Whether the server answered with an `isError` result or a JSON-RPC error; absent when it gave no answer.",
                          },
                        },
                      },
                      credential_revision: {
                        type: "string",
                        pattern: "^[0-9a-f]{16}$",
                        description:
                          "Set on a 2xx answered with the injected credential when it ends a rejection streak the sidecar knows of: the `credential_revision` of that credential. Only with a non-null `connection_id` and a 2xx `outcome`.",
                      },
                      required_scopes: {
                        type: "array",
                        minItems: 1,
                        maxItems: MAX_REQUIRED_SCOPES,
                        items: { type: "string" },
                        description:
                          "Set on a `403` answered through a connection whose `WWW-Authenticate` challenge is `insufficient_scope` and names scopes: the valid scope tokens it named. The platform records them as the connection's step-up demand (`requested_scopes`, minus what it holds) when it is an OAuth2 connection the run's actor still reaches, and stamps the run's `metadata.scope_requests[]` with the connection's whole standing demand. Only with a non-null `connection_id` and a `403` `outcome`.",
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      responses: {
        "204": { description: "Journaled (nothing with no actor)." },
        "400": {
          description:
            "`invalid_request`: a malformed body (more than 100 records, an unknown field, a value out of its bounds, a `credential_revision` on a record that cannot end a streak, a `required_scopes` on a record that is no 403 through a connection), or a record names an integration that is not a local one the run resolved (`param` points at it); or `connection_not_in_run`: a record names a connection the run did not bind to its integration (`param` points at it).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": { $ref: "#/components/responses/NotFound" },
        "500": { $ref: "#/components/responses/InternalServerError" },
      },
    },
  },
  "/internal/integration-bundle/{scope}/{name}": {
    get: {
      operationId: "getIntegrationBundle",
      "x-appstrate-space": { kind: "organization" },
      tags: ["Internal"],
      summary: "Fetch the archive of a local integration (manifest and server payload)",
      description:
        "Sidecar-only. Auth via Bearer run token. Returns the ZIP archive of a local integration (manifest and server payload; `server.entry_point` is relative to its root), which the sidecar fetches before starting the integration's runner. The integration must be declared by the run's agent, active in the run's space and local with a server.\n\nThe bytes are those of the version the run froze at launch:\n\n- a published version: `?version=` must be exactly that version (the spawn spec's `server.version`), never the latest;\n- a system integration: the copy loaded at boot;\n- a `draft` dependency override: the draft files as they are at fetch time.\n\nThe last two carry no version, and `?version=` is refused for them.\n\nAn ephemeral connect run is authorised by the grant its launcher published, for that one integration and version.",
      security: [{ bearerExecToken: [] }],
      parameters: [
        { $ref: "#/components/parameters/PackageScope" },
        { $ref: "#/components/parameters/PackageName" },
        {
          name: "version",
          in: "query",
          required: false,
          description:
            "Concrete published version to serve — exactly the one the run froze (the spawn spec's `server.version`). Omitted for a system integration (boot registry) and for a draft run (draft files); a version sent for those, or a different one, is a 404.",
          schema: { type: "string" },
        },
      ],
      responses: {
        "200": {
          description: "AFPS bundle bytes (ZIP).",
          content: {
            "application/zip": {
              schema: { type: "string", format: "binary" },
            },
          },
        },
        "401": { $ref: "#/components/responses/Unauthorized" },
        "429": { $ref: "#/components/responses/RateLimited" },
        "403": { $ref: "#/components/responses/Forbidden" },
        "404": {
          description:
            "The run's agent does not declare this integration, it is not active in the space or not a local one, the run froze no version for it, or `?version=` is not the version the run froze. For a connect run: the request names an integration or version outside its grant, or the grant is gone (the connect run ended, or it expired).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
        "409": {
          description:
            "The definition this run executes is no longer readable, so the dependency set that authorises this fetch cannot be enumerated — and is never re-derived from the mutable draft. Two distinct causes, told apart by the problem `code`: `run_definition_gone` (the `package_versions` snapshot pinned by `runs.version_ref` was deleted while the run was in flight) and `run_agent_deleted` (the agent package itself was deleted mid-run).",
          content: {
            "application/problem+json": {
              schema: { $ref: "#/components/schemas/ProblemDetail" },
            },
          },
        },
      },
    },
  },
} as const;
