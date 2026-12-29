// SPDX-License-Identifier: Apache-2.0

/**
 * `/api/mcp/o/:org` — the platform's inbound MCP server, exposed ONCE PER
 * ORGANIZATION (Streamable HTTP, stateless), and `/api/mcp/o/:org/s/:space`,
 * the same server pinned to one space. `:org` is the organization id (uuid).
 * Both protocol eras are served from one surface: MCP 2026-07-28 and the 2025
 * `initialize` handshake, each request answered in the era it speaks.
 *
 * There is no bare `/api/mcp` endpoint: a token is RFC 8707 audience-bound to
 * ONE canonical resource URI — the org's (`${APP_URL}/api/mcp/o/<orgId>`) or a
 * space's (`…/o/<orgId>/s/<spaceId>`) — so it is confined to that organization
 * or space — least privilege by construction. A space endpoint also accepts
 * its org's token. Multi-org access means several MCP server entries
 * client-side, each with its own token.
 *
 * Mounted under `/api`, so the platform auth pipeline runs first: the caller is
 * authenticated (session cookie, API key, or OIDC Bearer), the audience check
 * confirms a Bearer token is bound to THIS endpoint's resource, and the org-context
 * middleware membership-checks and pins the org — all before any tool runs. An
 * unauthenticated request is rejected with the standard platform 401. Ahead of it all, a
 * request that relies on the session cookie is refused from an untrusted origin (`mcpOriginGuard`).
 * `requireModulePermission("mcp", "read")` then gates access, and an org guard
 * asserts the resolved org equals `:org` (defence in depth, and the
 * authoritative check for API-key callers whose org comes from the key, not the
 * token audience). Tool invocation re-enters the platform in-process
 * (`app.fetch`) with the caller's auth forwarded — see ./tools.ts.
 *
 * Also serves RFC 9728 Protected Resource Metadata PER ENDPOINT so spec-compliant
 * MCP clients can discover this instance's authorization server, and registers
 * a `WWW-Authenticate: Bearer resource_metadata="…", scope="…"` challenge
 * (RFC 9728 §5.1) emitted on the 401 (no/invalid token) via the generic
 * auth-challenge registry — the trigger that lets a tokenless client start the
 * OAuth flow against the right resource.
 */

import { authorizeBundlePackages, heldPlacementAuthority } from "../../lib/package-access.ts";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import { Hono } from "hono";
import type { Context } from "hono";
import { z } from "zod";
import { createResourceServerChallenge } from "@better-auth/oauth-provider";
// `createInsufficientScopeError` marks the error it returns in a module-level
// WeakSet, and `createResourceServerChallenge` recognises it by asking
// `isInsufficientScopeError` — which it imports from `better-auth/oauth2`. The
// two must therefore come from the SAME `@better-auth/core` instance, or the
// marker lookup misses and the challenge is silently dropped (a 403 with no
// `WWW-Authenticate`, so no OAuth step-up for the client).
//
// `@better-auth/core` carries real peers (`jose`, `better-call`, `kysely`, …),
// so a peer skew — `apps/api` on one `jose` range, better-auth's transitive
// `jose` pinned to another — makes the package manager materialise two peer
// instances of the same version, and which one `better-auth` links to is
// install-order dependent. Importing through the `better-auth/*` façade (as
// `APIError` below already does) pins us to the instance the provider itself
// uses, whatever the peer graph looks like. Never reach for
// `@better-auth/core/oauth2` here.
import { createInsufficientScopeError } from "better-auth/oauth2";
import { APIError } from "better-auth/api";
import {
  parseMcpPost,
  serveDualEraPost,
  type AppstrateResourceProvider,
  type McpPost,
} from "@appstrate/mcp-transport";
import { OPERATION_INDEX_HEADING } from "../../lib/operation-index.ts";
import { requireModulePermission } from "@appstrate/core/permissions";
import {
  ApiError,
  forbidden,
  invalidRequest,
  methodNotAllowed,
  notFound,
} from "../../lib/errors.ts";
import { getActor } from "../../lib/actor.ts";
import { isBearerOnlyMethod } from "../../lib/bearer-only.ts";
import type { SpaceScope } from "../../lib/scope.ts";
import { enterSpaceById } from "../../middleware/space-context.ts";
import { rateLimitMcp } from "../../middleware/rate-limit.ts";
import { logger } from "../../lib/logger.ts";
import { getPublicAppOrigin } from "../../lib/public-url.ts";
import { registerAuthChallenge } from "../../lib/auth-challenges.ts";
import { registerProtectedResourceFamily } from "../../lib/protected-resources.ts";
import {
  recordAuditFromContext,
  trackAudit,
  type ContextAuditInput,
} from "../../services/audit.ts";
import type { AppEnv } from "../../types/index.ts";
import { dispatchInProcess } from "../../lib/platform-app.ts";
import { dispatchOrigin, type DispatchPin } from "../../lib/internal-dispatch.ts";
import { calledByLoop, issuingRun } from "../../lib/run-bearer.ts";
import { readAddableIntegrations } from "../../services/addable-integrations.ts";
import { ceilingAllows } from "../../lib/permissions.ts";
import { followRunTranscript } from "../../services/realtime-access.ts";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  MCP_RESOURCE_PREFIX,
  MCP_SCOPES,
  deriveMcpResourceUri,
  enclosingMcpResourceUris,
  getMcpOrgResourceUri,
  getMcpSpaceResourceUri,
  mcpBindingFromAudiences,
  parseMcpResourceUri,
} from "../../lib/audiences.ts";
import { SPACE_ID_RE } from "@appstrate/db/ids";
import { READ_ONLY_TOKEN, REAUTHORIZE, scopesOfPost } from "./call-space.ts";
import { ensureMcpResourceMintable } from "./oauth-resources.ts";
import { buildAgentPromptProvider } from "./agent-prompts.ts";
import {
  buildMcpTools,
  buildFileResourceProvider,
  deriveMcpSurface,
  type IntegrationUse,
  FORWARDED_AUTH_HEADERS,
  START_RUN_LONG_POLL_RESUME,
  type Dispatch,
  type McpObserver,
  type McpSurface,
} from "./tools.ts";
import { START_RUN_DEFAULT_WAIT_SECONDS } from "../../services/start-run-tool.ts";
import { ASK_USER_TOOL_NAME } from "@appstrate/core/question";
import {
  START_RUN_CHAT_RESUME,
  START_RUN_NOT_YOURS_TO_ANSWER,
} from "@appstrate/core/start-run-client";
import {
  SERVED_WITHOUT_CONNECTION_DISTINCTION,
  WARNING_CODES_PHRASE,
} from "../../lib/launch-warnings-text.ts";
import { buildRunTaskStore } from "./run-tasks.ts";
import { buildOperationIndex, buildOrgWideOperationIndex, operationIdGranted } from "./catalog.ts";
import { buildSkillServer } from "./skills.ts";
import { servedSkillsContext } from "../../services/served-skills.ts";
import { SKILL_URI_PREFIX } from "@appstrate/core/skill-address";
import { SPACE_LIST_INLINE_MAX } from "@appstrate/core/mcp-spaces";
import {
  listReachableSpaces,
  pinnedSpaceIds,
  requestedSpaceId,
  spaceDispatcher,
  NO_FALLBACK_HINT,
  type McpAudience,
  type McpSpace,
  type OrgWideSpaces,
} from "./spaces.ts";
import { toSpaceRoleReference } from "../../lib/space-role.ts";
import { requestFileAccess } from "../../lib/file-access.ts";

const MCP_SERVER_VERSION = "1.0.0";
/** The per-org POST endpoint, parameterised on the org id. */
const MCP_PATH = `${MCP_RESOURCE_PREFIX}/:org`;
/**
 * The endpoint pinned to one space — the only client-side pin. Its own OAuth
 * resource (`getMcpSpaceResourceUri`), which also accepts the org's token.
 */
const MCP_SPACE_PATH = `${MCP_PATH}/s/:space`;
/**
 * RFC 9728 §3.1 path-insertion well-known for each resource: the metadata URL
 * is built by inserting the well-known segment BEFORE the resource's path, so a
 * strict client probes `…/oauth-protected-resource` + `/api/mcp/o/:org` (or
 * `…/s/:space`). There is no bare well-known (no single generic resource).
 */
const PRM_PATH_PREFIX = "/.well-known/oauth-protected-resource";
const PRM_PATH = `${PRM_PATH_PREFIX}${MCP_PATH}`;
const PRM_SPACE_PATH = `${PRM_PATH_PREFIX}${MCP_SPACE_PATH}`;

// GUID-shaped (8-4-4-4-12 hex), NOT strict RFC version/variant — the security
// property is "no character that re-encodes" (rejects `/`, `.`, `%2F`, …), not
// which UUID version minted the id. `z.guid()` is the loose form; `z.uuid()`
// would additionally pin version/variant bits, which this check does not need.
const orgIdSchema = z.guid();

/**
 * Whether `:org` is a well-formed `organizations.id`. Validated before it reaches
 * either confinement check: the inbound audience guard derives the resource URI
 * from `c.req.path` (which preserves `%2F` / `%2E`), while the org-guard below
 * compares `c.req.param("org")` (which decodes them) — two normalizations of the
 * same segment. Rejecting anything that is not a bare GUID up front means a
 * crafted segment (`%2F`, `.`, `..`, sub-paths) can never reach, and be
 * normalized differently by, the two checks. Org ids never contain re-encodable
 * chars, so this rejects nothing legitimate.
 */
function isCanonicalOrgId(org: string | undefined): org is string {
  return org !== undefined && orgIdSchema.safeParse(org).success;
}

// JSON-RPC envelope-granularity limit per caller per minute. Sized for
// interactive agent loops (search → describe → invoke, repeated) while still
// bounding cheap abuse of search/describe, which touch no rate-limited route.
const MCP_RATE_LIMIT_PER_MIN = 120;

/** Not one of the server: its caller's own, whose name takes no prefix. */
const WITH_ASK_USER = `with your own \`${ASK_USER_TOOL_NAME}\` tool`;

/** Where a run puts what the instructions have a client ask: nobody answers it before it ends. */
const RUN_QUESTIONS = {
  asked: `Wherever these instructions say to ask the user, to offer options or to wait for an answer, take no action in its place: ask ${WITH_ASK_USER}, the options as its \`choices\`.`,
  told: "Nobody answers you during the run. Wherever these instructions say to ask the user, to offer options or to wait for an answer, take no action in its place: put the question, with every option, in this run's result.",
};

/** What the rest of the instructions assumes that a run does not have. */
const runPreamble = (questions: string) =>
  `You use Appstrate from inside a run, as the person who launched it: each call is checked against what that person may do at that moment. ${questions} A run you launched here can end \`input_required\`. ${START_RUN_NOT_YOURS_TO_ANSWER} The space your context designates is the one this run takes place in.

`;

/**
 * Server `instructions` injected into the client's system prompt, returned by
 * `initialize` and `server/discover`. Carries the cross-cutting context the tool descriptions and
 * per-operation OpenAPI schemas can't (purpose, entity model, the `@` scope
 * rule, async-run + SSE-not-callable behaviour), plus a GENERATED operation
 * index (`buildOperationIndex()`) so a client can pick an operationId directly
 * and skip a search round-trip.
 *
 * Still maintenance-free: the index is derived from the live catalog, so the
 * surface grows without editing this text. describe remains the source of truth
 * for input schemas.
 */
export function buildServerInstructions(
  permissions: ReadonlySet<string>,
  ceiling: ReadonlySet<string> | undefined,
  surface: McpSurface,
  audience: McpAudience = "client",
  orgSpaces?: OrgWideSpaces,
  readOnlyToken = false,
  asksQuestions = false,
): string {
  const rendersCards = audience === "chat";
  // A missing act is taught by ABSENCE (see `McpSurface`).
  const { invokes, runs, composes: inline, authors, importsPackages, validatesPackages } = surface;
  // A sentence naming an operation renders only for a caller its route grants,
  // unless the gate it sits under already implies that grant (org-wide: in any space).
  const granted = (operationId: string): boolean =>
    orgSpaces
      ? orgSpaces.reachable.some((s) => operationIdGranted(operationId, s.permissions, ceiling))
      : operationIdGranted(operationId, permissions, ceiling);
  const listsIntegrations = invokes && granted("listIntegrations");
  const readsIntegration = invokes && granted("getIntegration");
  // A run has nobody to hand a connect link to.
  const kicksOffConnect = audience !== "run" && invokes && granted("initiateIntegrationConnect");
  const connects = runs && kicksOffConnect;
  const runningAgents = runs ? "configuring or running" : "configuring";
  const agentUse = authors ? "building or configuring" : runningAgents;
  // The chat states who the caller is, their role and what the spaces it works in hold in its own
  // prompt, so it is sent to get_me only for a space that section does not name; an external
  // client learns all of it from get_me.
  const grounding = rendersCards
    ? `Your context says who you act for, your role and what the spaces this conversation works in hold; for a space that section does not name, get_me lists its connected integrations and those usable without a connection (prefer those when ${agentUse} an agent) and its agents.`
    : `Start by calling get_me to learn who you are acting for, your role in this organization, and which integrations are already connected or usable without a connection (prefer those when ${agentUse} an agent).`;
  // Both halves of the connect bullet below end the same way: the connect offer
  // is already in the tool result, and only its DELIVERY differs by client. The
  // chat renders the offer as a card itself, so the model must not restate it;
  // an external MCP client has no card, so the model hands the URL over. One
  // string for every connect kickoff, so the branches cannot drift apart.
  const connectDelivery = rendersCards
    ? "The client renders the connect button from this result on its own; your text must NOT duplicate it — do NOT paste the link, do not describe the button or where to click. Present the available options and wait for the user — do NOT poll, loop, wait on a run, or launch in the same turn."
    : "Give the caller that `connect_url` to open alongside any team option, then end your turn — do NOT poll, loop, wait on a run, or launch in the same turn.";
  // A direct inline launch needs no run-read permission. Each space must grant
  // invocation and launch together before it can be offered as a destination.
  const inlineSpaces = orgSpaces?.reachable.filter(
    (space) => space.surface.invokes && operationIdGranted("runInline", space.permissions, ceiling),
  );
  const launchesInline = inlineSpaces ? inlineSpaces.length > 0 : invokes && granted("runInline");
  const runOps = launchesInline ? "`runAgent`/`runInline`" : "`runAgent`";
  const launchesTeamAgent = orgSpaces?.reachable.some(
    (space) =>
      !space.personal &&
      space.surface.invokes &&
      operationIdGranted("runAgent", space.permissions, ceiling),
  );
  const ownIntegrationsBullet = surface.ownIntegrations
    ? `- Integrations you use yourself — only those of your own list, each as tools of your own. When a task needs one you hold no tool of, call \`search\` with \`kinds: ["integration_tool"]\`: it lists the integrations your person could give you, and its description says how to get one. An account a team shares is used through an agent of that team${launchesTeamAgent ? ": launch one in its space" : ", which your person launches"}.\n`
    : "";
  // Discovery-only (`mcp:read` alone): the operationId goes no further than describe.
  const verbs = invokes ? "discover and call" : "discover and inspect";
  const pickOperation = invokes
    ? "then call describe for its input schema and invoke_operation to run it"
    : "then call describe for what it does and the shape of its input";
  const packageImportGuidance = importsPackages
    ? " Call `import_package_file` only when validation returns BOTH `valid: true` AND `importable: true`, and the user asked to add the package. If conflicts make it non-importable, report them instead of attempting a doomed mutation."
    : "";
  // Authoring a package means an inline run writing it; without that grant only the
  // validation half of the bullet is true, and without validation there is no bullet.
  const packageFiles = inline
    ? "Local MCP integration authoring — call `get_runtime_capabilities` first, have one inline run, whose manifest declares `@appstrate/sandbox` for its workspace and shell, create the integration manifest + server files, package them from the package root with that shell (for example `python3 -m zipfile -c package.afps manifest.json <entry-point> ...`), then publish that archive with `publish_file` and pass the returned `appfile://` URI to `validate_package_file`."
    : validatesPackages
      ? "MCP package files — to check an existing archive, pass its `appfile://` URI to `validate_package_file`."
      : null;
  // Both need `invoke_operation`; the integration preference order they sit
  // beside names no tool, so every caller gets it.
  const concurrencyBullet = invokes
    ? `- Writes are read-then-write — a versioned resource's result carries \`etag\`; send it back verbatim as \`if_match\` on the next write to it. Package draft updates (\`updateAgent\`, \`updateSkill\`, …) REQUIRE it (428 without): read the package first, then write with its \`etag\`, and use the \`etag\` of each write's result for the next one. A 412 means it changed in between: re-read, reapply your change, retry.
`
    : "";
  const heavyListBullet = invokes
    ? `- Heavy list responses — list operations paginate with \`query: { limit, startingAfter }\` (pass the last row's \`id\`; \`hasMore\` says whether another page follows), except in-memory catalogues (the integration and model-provider lists), which take \`offset\`; some${listsIntegrations ? " (e.g. `listIntegrations`)" : ""} also take a \`fields\` selector (comma-separated projection; describe shows it when available). On heavy lists request only the fields you need${listsIntegrations ? ' — e.g. `fields: "id,active,block_user_connections"` on `listIntegrations` —' : ""} and read a single row's detail operation when you need its full \`manifest\`.
`
    : "";
  const integrationListing = listsIntegrations
    ? ` \`GET /api/integrations\` lists every integration with an \`active\` flag (activated for this space), \`user_connections_blocked\` (whether you may connect your own account here), \`block_user_connections\` (the space's own block) and \`organization.block_user_connections\` (the organization's, which holds in every space); use it to tell tiers 2 and 3 apart.`
    : "";
  // Everything about launching a run — intro sentences, run bullets, readiness
  // and connect guidance — is absent together for a caller who cannot launch.
  const runIntro =
    audience === "run"
      ? " To launch a run and get its result, use your own `start_run` tool when you have one."
      : runs
        ? ` To launch a run, use the start_run tool directly: it launches the run, follows it within the call, or returns right after the launch with \`wait: 0\`.`
        : launchesInline
          ? " To launch an inline run without waiting, describe runInline and call it with invoke_operation."
          : "";
  // A `done:false` run is still going: its end resumes the chat's conversation, and is told to
  // no external client, which waits on it.
  const doneFalseFollowUp = rendersCards ? START_RUN_CHAT_RESUME : START_RUN_LONG_POLL_RESUME;
  const defaultWait = rendersCards
    ? "Its wait lasts as long as your turn allows"
    : `Its wait is short (${START_RUN_DEFAULT_WAIT_SECONDS} s unless \`wait\` says otherwise)`;
  // The chat's own prompt holds the longer form.
  const leadRun =
    inline && !rendersCards
      ? " Work on common material (a repository, a large folder) belongs to ONE inline run that declares `@appstrate/sandbox` and the `start_run`/`cancel_run` tools of `@appstrate/platform`, plus all its children need: it launches them itself, in its own workspace by default."
      : "";
  const runBullets = runs
    ? `- Runs are asynchronous: triggering one returns the created run resource (use its \`id\`), then it moves pending→running→success|input_required|failed|timeout|cancelled. When you need the result of a run you are launching now, prefer \`start_run\` over manually composing ${runOps} plus \`getRun\`; it launches the run and follows it in one call. Use \`getRun\` with \`query: { wait: true }\` when you are inspecting or waiting on an existing run that \`start_run\` did not launch in this ${rendersCards ? "conversation" : "turn"}; for a run \`start_run\` returned with \`done:false\`, see the shortcut below.
- Shortcut — \`start_run\` launches a run, then waits for it within the call and returns \`{ id, packageId, status, done:true, result?, question?, error?, warnings, files?${orgSpaces ? ", space" : ""} }\` once the run is terminal (\`question\`: what a run that ended \`input_required\` asks, which \`start_run\` with \`kind:"answer"\` answers; \`error\`: the run's own failure; \`warnings\`: see the connect bullet). ${defaultWait}: keep it for a single short run, and pass \`wait: 0\` to get the run back right after the launch for long or parallel work. \`done:true\` means the run is over: do not call \`getRun\` to wait for it. \`done:false\` means its wait ended first. ${doneFalseFollowUp}${leadRun}
`
    : "";
  const authKeySource = readsIntegration
    ? `<the error's auth_key, or when it carries none an \`auth_key\` of the \`auths\` that \`getIntegration\` returns${orgSpaces ? " in the run's space" : ""}>`
    : "<the error's auth_key>";
  const teamLaunches = inlineSpaces?.filter((space) => !space.personal);
  // A loop's inline run keeps its launcher's connections in every space: another space offers none.
  const missingConnectionChoice =
    !surface.ownIntegrations && teamLaunches?.length
      ? ` For an inline run in the personal space, on \`not_connected\`, with or without a \`connect_url\`, first check \`get_me\` in these team spaces with launch permission: ${teamLaunches.map((space) => space.id).join(", ")}. In the personal space you have what your teams use and you read there (integrations, skills, agents) and their OAuth clients, never their connections. If a connection is usable there, name that space alongside connecting one's own and wait for the user's choice.`
      : "";
  // A refusal's connection serves the run's space: a client of another space may not reach it.
  const runSpace = orgSpaces ? ", `space_id`: <the run's space>" : "";
  const connectFlow = connects
    ? ` For a \`not_connected\`, \`needs_reconnection\` or \`auth_key_mismatch\` item without a link, offer to connect or reconnect. For a \`needs_reconnection\` item with a \`remedy\`, the account cannot be identified: its connection_id is diagnostic. Follow \`rebind_by_admin\` or \`rebind_by_schedule_owner\` by naming who must change the binding. With \`new_connection\`, offer another available connection or creation if permitted; bind the selected ID explicitly. Existing shares, pins and schedules still use the original ID. Wait for the user to choose that remedy. Only after they choose it, CALL \`invoke_operation\` with \`operation_id: "initiateIntegrationConnect"\`${runSpace}, \`path_params: { packageId: "<id>", authKey: "${authKeySource}" }\` and \`body: { scopes: <the error's required_scopes, verbatim, when it carries them>, connection_id: <the error's connection_id, for an owned needs_reconnection item without a remedy only — the existing connection is then reconnected in place instead of duplicated, with no scopes> }\`. Forwarding \`required_scopes\` is what makes the consent cover the scopes the run needs instead of re-granting the same insufficient set. This op is auth-type-agnostic — it works for every auth (oauth2, api_key, basic, mtls, custom), so you never inspect the auth type yourself — and its result is what carries the \`connect_url\`; without that call there is none, so never promise a connect link you did not just obtain this turn.`
    : "";
  // Outside a run's refusal there is no error item to read the auth key from.
  const requestedAuthKey = readsIntegration
    ? "<an `auth_key` of the `auths` that `getIntegration` returns>"
    : "<the auth key the caller named>";
  const connectOnRequest = kicksOffConnect
    ? `
- Connecting an integration on request — when the caller asks to connect one, or to add one more connection (another account) to one already connected, CALL \`invoke_operation\` with \`operation_id: "initiateIntegrationConnect"\` and \`path_params: { packageId: "<id>", authKey: "${requestedAuthKey}" }\`. The same call serves both: where the integration declares it, a new connection has the provider ask which account instead of reusing the one already signed in. ${connectDelivery}`
    : "";
  const pins = granted("upsertMyIntegrationPin");
  // No link for it: an upgrade in place widens every agent using the connection. A launch
  // override beats a member pin and a soft default, and works for inline runs too.
  const stick = pins ? " For a stored agent, `upsertMyIntegrationPin` makes it stick." : "";
  const newId = granted("listIntegrationConnections")
    ? " Once the user finished the link, its id is the newest connection of that integration and account in `listIntegrationConnections`."
    : " Once the user finished the link, a retry without overrides answers `must_choose_connection` when `source` is `fallback_auto`: its `candidate_connections` list the new one. For a `member_pin` or `org_default`, it must be named in a pin or an override.";
  const insufficientScopes = connects
    ? ` An \`insufficient_scopes\` item carries no \`connect_url\`: act on its \`remedy\`. \`rebind_by_admin\` or \`rebind_by_schedule_owner\`: create nothing, tell the user an admin (or the schedule's owner) must switch that binding. \`new_connection\` or \`upgrade_or_new\`: offer to create a NEW connection. Only after the user chooses it, create it (as above, WITHOUT \`connection_id\`, \`scopes\` = its \`required_scopes\`) and retry with \`connection_overrides\` naming it.${newId}${stick} Under \`upgrade_or_new\` only, you may pass \`connection_id\` instead, upgrading the connection in place, when the user explicitly chose it after you told them it widens every agent using that connection.`
    : ` An \`insufficient_scopes\` item carries no \`connect_url\`: tell the user to create a connection with its \`required_scopes\` (or have the existing one upgraded) in Appstrate and bind it to this run.`;
  const excessScopes = ` An \`excess_scopes\` item means the integration refuses a connection granting more than the agent asks (\`extra_scopes\` names what is extra). Never upgrade that connection. Its \`remedy\` says who changes the binding, as on \`insufficient_scopes\`: otherwise name a narrower connection in \`connection_overrides\`, or have one created with only its \`required_scopes\`.`;
  const pinChoice = pins
    ? ` For a stored agent, a member pin makes the choice stick for its later runs: \`upsertMyIntegrationPin\` (path: the agent id and the integration id; body \`{ connection_ids: [...] }\`).`
    : "";
  // This server's `start_run` strips the link from a started run's warnings for every caller
  // (tools.ts); only the chat's own launcher keeps it, for the connect card it renders.
  const warningConnect = rendersCards
    ? "; the chat client renders a connect button under the run itself when connecting would help). Report the result as lacking that integration and offer to connect it when that button appears — do NOT paste or promise a link"
    : `; a warning here never carries a \`connect_url\`). Report the result as lacking that integration and offer to connect it when the warning carries a connect target — ${connects ? "when the caller asks, start it with `initiateIntegrationConnect` from the warning's `auth_key` and `required_scopes`, as for an error item below" : "connecting it is for the user to do"}`;
  const connectBullets = runs
    ? `
- Connecting or reconnecting an integration before a run — an integration may be unconnected, expired, needs-reconnection, under-scoped, or otherwise unusable. Do NOT pre-validate just to launch a "do it now" ${inline ? "inline run" : "run"}: \`start_run\` already runs the same readiness preflight and returns a 409 \`missing_integration_connection\` without consuming credits when the ${inline ? "manifest" : "agent"} cannot run. A declared integration blocks the launch only when the ${inline ? "manifest" : "agent"} marks it \`required\` or what is bound is broken or ambiguous: an optional one with no usable connection, bound to none on purpose (\`[]\`), or inactive in the space lets the run start without it, and the result's \`warnings\` names it with the code that state would raise as an error (${WARNING_CODES_PHRASE}; \`integration_unbound\` alone: a pin or override chose \`[]\`; ${SERVED_WITHOUT_CONNECTION_DISTINCTION}), same \`field\` and fields as an error item; \`auth_key\` and \`required_scopes\` only when connecting would help${warningConnect}; do not start a connect flow or re-run unless the caller asks. Three \`warnings\` items are about the run, not an integration, and it starts all the same: \`skill_scripts_need_sandbox\` on \`field: skills.<id>\`, a skill of the ${inline ? "manifest" : "agent"} ships scripts and no declared integration gives the run a workspace to execute them in; declaring \`@appstrate/sandbox\` gives it one on an instance with a sandbox backend (without one, that declaration makes the launch refuse with \`sandbox_backend_missing\`); \`skills_fill_context\` on \`field: skills\`, the skills loaded in the system prompt take more than a quarter of the model's context window; \`on_demand: true\` in \`skills_configuration\` leaves only a skill's name, description and location there until the run needs it; \`timeout_capped\` on \`field: timeout\`, the \`timeout\` is above this instance's ceiling, so the run ends earlier, after the time \`message\` gives: no value lifts it, only a smaller task or several runs. Change the ${inline ? "manifest" : "agent"} only if the caller asks. A \`must_choose_connection\` warning is answered by a re-run naming a candidate in \`connection_overrides\` (the exception below), an \`integration_not_active\` one by activating the integration, never by connecting. When the request names a connection (its label or account), resolve its id from \`get_me\` (each integration entry lists its \`connections\`; \`active: false\` on the entry means the integration is off in that space, a configuration refusal to repair) and pass \`connection_overrides\` BEFORE launching${inline ? "; declare every integration the request relies on `required: true` so that a missing or ambiguous binding is a 409 `must_choose_connection` listing the candidates, never a run that starts without it" : ""} — never launch without the integration the user asked for. A schedule write answers \`warnings: null\` when it judged nothing (disabled, no resolution-affecting change, or written for another member, whose connections it never reveals) and \`[]\` only when it judged and found nothing to report. If \`start_run\` fails with field errors whose \`field\` is \`integrations.<id>\`, read each item’s \`code\` before choosing a remedy. On \`integration_not_active\`, offer activation and wait for the user’s choice. Never start a connection for this code, even without a \`connect_url\`. For a connection error, proceed by looking ${connects ? "FIRST " : ""}for a \`connect_url\` on the item.${missingConnectionChoice} When it HAS one, reuse that offer; do not start another connect flow. ${connectDelivery}${connectFlow}${insufficientScopes}${excessScopes} On a later turn, call \`start_run\` again; when readiness passes, proceed with the run.
- The exception — code \`must_choose_connection\` on \`integrations.<id>\` is NOT a connect problem: the platform will not pick the connection itself — the user holds several, or only connections other members share, which are never used without an explicit choice — and needs you to say which one to use. Do NOT start a connect flow for it (another connection makes the ambiguity worse). Retry the SAME \`start_run\` call with the top-level \`connection_overrides\` argument, mapping that integration id to the candidates' \`id\`s: \`connection_overrides: { "<id>": ["<candidate_connection_id>", ...] }\`. Always an ARRAY — a bare id is refused before the launch. The key is the integration id itself — not the error's \`field\` path. The error's \`candidate_connections\` carry a \`label\`, an \`account_id\`, \`owned_by_actor\`, \`needs_reconnection\`, \`scopes_granted\`, \`missing_scopes\`, \`extra_scopes\` and \`refused_broader\`: read those to choose — if the user named an account, match it there rather than listing connections in a separate call. Never pick a candidate whose \`needs_reconnection\` is true (the run fails on it); if it is the one the task needs, its owner can renew an identified account. For an unidentified account, ask for another available connection or a replacement for that binding. Prefer a candidate whose \`missing_scopes\` is empty, the one with the fewest \`extra_scopes\` among them: one with missing scopes answers \`insufficient_scopes\`, one whose \`refused_broader\` is true answers \`excess_scopes\`. A candidate with \`owned_by_actor: false\` is another member's shared account, so that choice visibly matters: use it only when the user named it, otherwise ask. Name several only when the task genuinely needs them all (the run's tools then take a required \`connection\` argument); otherwise pick one candidate yourself when nothing distinguishes them, and ask the user only if the choice visibly matters. An enabled schedule write answers this code for the user's one connection too: name the candidate in the schedule's own \`connection_overrides\`.${pinChoice}
- Code \`auth_serves_no_selected_tool\` on \`integrations.<id>\` is not a connect problem either: the connection its \`connection_id\` names was explicitly bound (your \`connection_overrides\`, or a pin or default) and was made on an auth that exposes none of the agent's selected tools, so reconnecting it changes nothing. When you passed \`connection_overrides\`, retry without that id; when a pin or default binds it, tell the user which connection to take out of the set.
- Codes \`auth_key_serves_no_selected_tool\` and \`auth_key_on_unauthenticated_integration\` on \`integrations.<id>\` are not connection problems at all: the agent's own \`auth_key\` (its \`required_auth_key\`) names an auth that exposes none of the agent's selected tools, or one of an integration that declares no auth method, so no connection, pick or override can clear it. Do not start a connect flow. ${inline ? "For an inline run you wrote that configuration: fix `auth_key` or `tools` for that integration in your manifest and retry; for a stored agent, do not retry — tell" : "Do not retry — tell"} the user the agent's configuration must change (its \`auth_key\` for that integration, or its tool selection).
- Code \`required_integration_unbound\` on \`integrations.<id>\` is not a connect problem: the agent requires that integration and a pin, or a stored schedule's \`connection_overrides\`, binds it to none (\`[]\`). It clears by naming a connection in that layer, or in \`connection_overrides\` (a run override outranks a member pin, not an admin pin); tell the user which. In \`connection_overrides\`, \`[]\` runs without the integration, and for a required one answers \`required_integration_unbound\` unless an admin imposes a set; connections an admin imposes on the integration (an admin pin or an enforced org default) stay bound whatever you pass, so the override only adds to them (\`[]\` adds nothing) and a connection outside a set that allows no additions answers \`override_outranked\`.`
    : "";
  return `${audience === "run" ? runPreamble(RUN_QUESTIONS[asksQuestions ? "asked" : "told"]) : ""}Appstrate runs autonomous AI agents, with a sandboxed workspace for the ones that execute code. The tools here let you ${verbs} any operation of the Appstrate REST API — their own descriptions tell you how. ${readOnlyToken ? `${READ_ONLY_TOKEN} ` : ""}${grounding} The operation index at the end of these instructions lists the operations available to your role by tag; it is your primary way to find an operation. Default to picking an operationId straight from that index, ${pickOperation}. The index covers operations only: use search to find ${surface.ownIntegrations ? "agents and the integrations you could be given" : "agents and integration tools"}, which it alone lists completely, and skills, and for an operation only when the index is genuinely ambiguous or a capability you expect isn't listed (pass \`kinds: ["operation"]\` then). Never guess an operationId or body shape: describe is the source of truth for the input schema. When a task needs several items of one kind (${surface.ownIntegrations ? "" : "the integration tools you are about to call, "}a few operations), describe them in ONE call with \`ids\`, never one describe per item: each call is a round trip.${runIntro}

## Core model
Organization → Spaces (id \`spc_…\`, one default) → Agents → Runs. End-users (\`eu_…\`) are external identities for embedded use. Packages (agents, integrations, skills…) are identified as \`@scope/name\` (e.g. \`@appstrate/my-agent\`). Depending on the operation this is passed either as a single \`packageId\` param or split into separate \`scope\` and \`name\` params — describe shows which; always keep the \`@\`, and the \`/\` when it's a single param.

## Org & space context
${orgSpaces ? orgWideSpaceContext(orgSpaces, !rendersCards, inlineSpaces ?? [], surface.creates || importsPackages, kicksOffConnect, readsIntegration, asksQuestions) : pinnedSpaceContext}

## Beyond the per-operation schemas
${runBullets}${
    packageFiles
      ? `- ${packageFiles}${packageImportGuidance} Archive bytes stay server-side throughout.
`
      : ""
  }- Streaming/SSE operations (live logs, realtime) cannot be called through this server; fetch logs or poll instead.
- Wire JSON is snake_case, except universal id/timestamp fields (id, createdAt…) which stay camelCase.
- A refused call is a tool result with \`isError: true\` and \`{ code, error, … }\`. \`missing_argument\`, \`unknown_argument\`, \`invalid_argument\`, \`unknown_operation\`, \`unknown_space\` and \`space_mismatch\` mean fix the call (\`arguments\` names the faulty ones, \`accepted\` lists what is valid) and retry — except a missing \`space_id\`, which is the user's choice (see the space rules). \`not_granted\` (a permission, or a file you may see but not download) is final: report it. An operation the route answered with an HTTP error is not a refusal: it comes back as \`{ status, body }\` with \`isError: true\`; read \`body\` to decide — except a \`403\` your permissions explain, which is a \`not_granted\` refusal.
${heavyListBullet}${concurrencyBullet}${
    authors
      ? `- Integration tool selection — an agent's \`integrations_configuration[id].tools\` resolves as: omitted/undefined → inherits the integration's \`default_tools\`; \`[]\` → no tools (overrides the default); \`["a","b"]\` → exactly those tools; \`"*"\` → all upstream tools (requires \`allow_undeclared_tools\`). List only the tools the agent needs; omit \`tools\` only when it needs the whole default, which can hold write tools. A declared integration whose selection resolves to NOTHING is rejected at publish and at import (\`no_tools_selected\` on \`integrations_configuration.<id>.tools\`) and fails to start in a draft run (its tools are unavailable; a \`required\` one stops the run) — so never leave an integration declared with an empty effective selection: either select at least one tool, or remove it from \`dependencies.integrations\`. A declared integration is optional unless \`integrations_configuration[id].required\` is \`true\`: without a usable connection an optional one is reported in the run's \`warnings\` and the run starts anyway; a required one refuses the launch. Mark \`required\` only what the agent cannot work without.${
          granted("getIntegration")
            ? " An integration's `default_tools` and full `tool_catalog` are on its detail operation (`GET /api/integrations/{packageId}`); read it before selecting tools so you pick real tool names and know what the default grants."
            : ""
        }
`
      : ""
  }${ownIntegrationsBullet}- Integration preference — when ${surface.ownIntegrations ? "an agent you build" : "a task"} needs an integration, prefer in order: (1) one the caller has already connected (listed by get_me — connecting it was an explicit choice) or one active here that is usable without a connection (get_me's \`unauthenticated_integrations\`), then (2) one that is activated for this space but not yet connected, then (3) one that is neither. Never activate or connect an integration the caller did not ask for: surface that it would be needed and let them decide.${integrationListing}${connectOnRequest}${connectBullets}

${OPERATION_INDEX_HEADING}
${orgSpaces ? buildOrgWideOperationIndex(orgSpaces.reachable, ceiling, !rendersCards) : buildOperationIndex(permissions, ceiling)}`;
}

const ORG_BOUNDARY =
  "To act in another organization, connect that organization's own MCP server (its URL carries its id).";

const pinnedSpaceContext = `This MCP server is scoped to ONE organization — the one this endpoint serves — and to the one space this connection is pinned to; every operation runs there and you never send those ids per call. ${ORG_BOUNDARY} A refusal for your role (\`403\`, \`not_granted\`) is final: report it. A configuration refusal (an agent or integration not active in the space, a connection missing or needing reconnection) is repairable: offer its remedy (connect, or \`activatePackage\` when your role allows).`;

/**
 * The space hierarchy, written once for every tool that takes `space_id`. Step 3 names the
 * personal space whatever the caller's role there: a role that refuses the act answers with a
 * refusal listing where it is allowed, which the model relays. Measured with a real model: told
 * in advance that the personal space refuses, it picks the one space that allows and never asks.
 */
function orgWideSpaceContext(
  spaces: OrgWideSpaces,
  names: boolean,
  inlineSpaces: readonly McpSpace[],
  creates: boolean,
  connects: boolean,
  readsIntegration: boolean,
  asksQuestions: boolean,
): string {
  // Said where the question arises: a real model follows a "reply" here over a rule elsewhere.
  const asks = asksQuestions
    ? {
        whichListed: `Then ask ${WITH_ASK_USER} which of those spaces to use, each a choice by its name.`,
        whichOption: `Then ask ${WITH_ASK_USER}, never in a message that lists the options: the reason goes in the question, every option below that applies is a choice, and only the user's answer chooses one.`,
        whichTeam: `ask ${WITH_ASK_USER} which of the team spaces where your role allows it to use.`,
      }
    : {
        whichListed: "Then halt: ask the user which of those spaces to use, by name, and wait.",
        whichOption:
          "Reply with the reason and every option below that applies, and wait: only the user's answer in a later message chooses one.",
        whichTeam: "offer the team spaces where your role allows it and let the user pick.",
      };
  const personal = spaces.reachable.find((space) => space.personal);
  const ownList = spaces.reachable.some((space) => space.surface.ownIntegrations);
  const proxySpaces = spaces.reachable.filter((space) => space.surface.proxies);
  const proxyTeams = proxySpaces.filter((space) => !space.personal);
  const personalActs = personal
    ? [
        ...(inlineSpaces.length ? ["an inline run (including a launch without waiting)"] : []),
        ...(creates ? ["a new package (agent, skill, integration)"] : []),
        ...(proxySpaces.length ? ["a direct integration tool call (`call_integration_tool`)"] : []),
      ]
    : [];
  // With no designated space, the server falls back to the personal space for these.
  const fallbackActs = personal
    ? [
        ...(connects
          ? ["a new connection (`initiateIntegrationConnect` without `connection_id`)"]
          : []),
        ...(readsIntegration ? ["`getIntegration`"] : []),
      ]
    : [];
  const personalFallback = fallbackActs.length
    ? `; for ${fallbackActs.join(" and for ")}, omit it too: the server uses your personal space${readsIntegration ? ", so `getIntegration` gives the integration's state there (name a space to read it elsewhere)" : ""}; your reply names that space, and a refusal there is reported and asked about, never retried in another space`
    : "";
  const personalStep = !personal
    ? "You have no personal space: steps 4 and 5 apply to every act."
    : personalActs.length === 0
      ? "Not applicable to this connection: steps 4 and 5 apply to every act."
      : `For ${personalActs.join(", ")}: your personal space (the one marked \`your personal space\`); your reply names it. Send it there first, whatever your role there and even when another space looks better suited or is the only one where it would work: a refusal or a space that cannot serve is the next rule's case, never a reason to start in another space.`;
  return `This MCP server is scoped to ONE organization — the one this endpoint serves — and reaches every space of it where you hold a role. ${ORG_BOUNDARY}
- Use \`describe\` on an operation without choosing a space: it reports where its route acts. An organization-level operation acts in no space: omit \`space_id\` and never ask which space, whatever the steps below say. A route with a space in its path, query or body uses that destination. For other space operations send the space the user named. When no space is named, call the tool: the server uses the connection or conversation's designated destination, or, when the destination is ambiguous, refuses with \`missing_argument\` on \`space_id\`, listing the eligible spaces in \`accepted\` and by name in \`error\` (above ${SPACE_LIST_INLINE_MAX} spaces \`error\` gives only their count: read the names from \`get_me\`). ${asks.whichListed} Never pick one yourself; once the user answers, call again with that \`space_id\`. These rules choose the destination:
  1. Only one space is listed (a conversation limited to a space, a narrowed credential): that one.
  2. The user's request names a space: that one.
  3. ${personalStep}
  4. For an act step 3 does not name (never for one it names, whatever space the conversation was opened in): the space your context designates (for the chat, the space the conversation was opened in); with none, omit the argument so the server can list the spaces to ask the user about${personalFallback}. A space is not designated because the request would work there.
  5. A credential with no personal space (API key, end-user, delegated credential) uses its own space; when several are reachable and nothing designates one, call without the argument and ask the user which of the spaces the server lists.
- When the space this order gives cannot serve the request, STOP: make no further call that changes anything or acts elsewhere (no activation, no offer, no connect flow, no run in another space). ${asks.whichOption} Naming an integration in the request is not that answer. Offer another space only when your role there allows the act (${names ? "the `space_id` schema gives your role in each" : "your context gives your role and what it allows in each"}; \`granted_in\` and \`active_in_spaces\` list them).${inlineSpaces.length ? ` For every inline-run alternative below, the ONLY spaces with launch permission are${names ? `: ${inlineSpaces.map((space) => space.id).join(", ")}` : " those whose `can` holds `inline_runs`"}. A reachable connection or active integration in any other space does not authorize a run there. Check the integration and connection only in eligible spaces; pass their space_id to search or get_me.` : ""}
  (a) The integration is off there (\`active: false\`, \`integration_not_active\`). Options: activating it there (\`activatePackage\`: path \`id\` naming that space, when your role allows; in your personal space you have what your teams use, so it is on there when a team where you may run agents and read it has it active, and a team space asks the role it asks); using it in a named space where it is active and the requested action is allowed; for an organization owner or admin, offering it to the organization (from chat, the organization catalog; otherwise \`setPackageAccess\` with an unconfined credential), which activates it in every team space (\`all_team_spaces\`) that has no row of its own, and so, derived, in the personal space of whoever may run agents and read it in one: a space's own switched-off row still wins, and no connection becomes reachable by it. Offering an agent answers \`warnings\` naming the integrations it declares that are not offered as widely: offer those too.
  (b) The connection needed is missing or not reachable there (a colleague's connection shared with team spaces only never reaches a personal space). Options, both to state: ${ownList ? "launching an agent of a named team space that uses it there (verify the connection there with `get_me`)" : "using it in a named team space that allows the requested action (verify the connection there with `get_me` or `search`)"}; connecting one's own.${proxySpaces.length ? ` For a direct call, when the personal search returns the integration in \`not_ready\` with \`not_connected\`, even with a link, search for its tool before replying in these team spaces allowing \`call_integration_tool\`: ${proxyTeams.map((space) => space.id).join(", ") || "none"}. Name a team whose search returns the tool alongside connecting one's own; call the tool only after the user chooses.` : ""} Never suggest sharing a member's account for a need that is only the caller's own.
  (c) Your role there does not allow the act (\`not_granted\`, 403 \`inline_run_not_allowed_in_space\`): ${NO_FALLBACK_HINT}
  To launch an existing agent, use a space where it is active (\`agent_not_active_in_space\`, \`active_in_spaces\`). Activating an agent, or sharing it into a team space so that it lands ON, refuses nothing: the response's \`warnings[]\` names each declared integration inactive in that space, and a \`required: true\` one will refuse its launch there — offer to activate it, with the user's agreement.
- When the request or its context designates a space, pass that \`space_id\` to \`search\` too. For “list available agents” in a conversation opened in a space, list only that space. An empty result is the answer: report it and wait for the user to request a wider search. Omit \`space_id\` to search every space only when the space is unknown or the user explicitly requests a cross-space search. \`searched_spaces\` lists only the spaces that supplied entries shown in the result; each item’s \`granted_in\` names the spaces where you reach it.
- A personal space takes no API key, end-user or space-level OIDC client (409 \`personal_space_takes_no_keys\`, \`personal_space_takes_no_end_users\`, \`personal_space_takes_no_oauth_clients\`); an organization-level OIDC client (dashboard SSO) has no space to pick. For the other three, the team space the request names, else the one your context designates, where your role allows it; with none, ${asks.whichTeam}
- Space names are not unique: every machine field — \`space_id\`, \`granted_in\`${names ? ", the index's `[…]`" : ""} — names a space by id.`;
}

function forwardAuthHeaders(src: Headers): Headers {
  const out = new Headers();
  for (const name of FORWARDED_AUTH_HEADERS) {
    const value = src.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

/** An error naming its own scopes keeps them in the challenge; a 401 names them all. */
function bearerChallenge(error: Error, resource: string): string | undefined {
  const challenge = createResourceServerChallenge(error, resource, { challengeScopes: MCP_SCOPES });
  return new Headers(challenge?.headers).get("WWW-Authenticate") ?? undefined;
}

/** Whether the caller presents an OAuth access token bound to an MCP resource. */
function isResourceToken(c: Context<AppEnv>): boolean {
  const audiences = c.get("authExtra")?.tokenAudiences;
  return Array.isArray(audiences) && mcpBindingFromAudiences(audiences) !== undefined;
}

/** Set by the middlewares below: the parsed body and, org-wide, the spaces. */
type McpEnv = AppEnv & { Variables: { mcpPost?: McpPost | null; mcpOrgSpaces?: OrgWideSpaces } };

/** A tool or act is offered when one reachable space grants it; the guard decides each call. */
export function unionSurface(spaces: readonly McpSpace[]): McpSurface {
  const any = (key: keyof McpSurface) => spaces.some((s) => s.surface[key]);
  return {
    invokes: any("invokes"),
    runs: any("runs"),
    composes: any("composes"),
    authors: any("authors"),
    creates: any("creates"),
    listsFiles: any("listsFiles"),
    importsPackages: any("importsPackages"),
    validatesPackages: any("validatesPackages"),
    proxies: any("proxies"),
    proxiesClosed: any("proxiesClosed"),
    ownIntegrations: any("ownIntegrations"),
  };
}

/**
 * How the credential this request carries uses integrations, read off the credential alone, never
 * off `renders_cards`, which any client may send. The credential proxy is bearer-only
 * (`isBearerOnlyMethod`) and the tools that reach it re-enter it with that same credential, so a
 * cookie session is offered none of them.
 */
function integrationUse(c: Context<AppEnv>): IntegrationUse {
  if (calledByLoop(c)) return "own_list";
  return isBearerOnlyMethod(c.get("authMethod"), "Credential proxy") ? "proxy" : "none";
}

/**
 * Injection seam for the audit sink. Production uses `recordAuditFromContext`;
 * the integration suite substitutes a sink whose insert it controls, to prove
 * the MCP response does not wait on it.
 */
export interface McpRouterDeps {
  recordAudit?: typeof recordAuditFromContext;
}

export function createMcpRouter(deps: McpRouterDeps = {}): Hono<AppEnv> {
  const recordAudit = deps.recordAudit ?? recordAuditFromContext;
  const app = new Hono<McpEnv>();

  // Register the MCP protected-resource FAMILY (RFC 8707 audience binding).
  // The concrete resources are dynamic (one URI per org and per space, created
  // at runtime) so they cannot be enumerated at registration time — the family
  // owns the whole `/api/mcp/o` sub-tree:
  //   - `deriveUri(path)` maps an endpoint path to its canonical org or space
  //     URI, and `enclosingUris` adds the org URI a space endpoint also accepts,
  //     so `enforceResourceAudience` (inbound) requires one of those in the
  //     token `aud`: a token for org A on `/api/mcp/o/B`, or for space S on the
  //     org endpoint or on another space, is a mismatch and 401s.
  //   - `ownsUri(uri)` recognises an MCP URI as protected without a request
  //     path, for outbound confinement (an MCP token may not be replayed on a
  //     non-resource route) and the AS mint-time self-service gate.
  //   - `ensureMintable(uri)` writes a live space's `oauth_resources` row when
  //     the AS is asked for it, so the provider can resolve it.
  // `ownsUri` accepts exactly the URIs `deriveUri` emits: `parseMcpResourceUri`
  // binds only a canonical org or space URI.
  registerProtectedResourceFamily({
    prefix: MCP_RESOURCE_PREFIX,
    deriveUri: deriveMcpResourceUri,
    ownsUri: (uri) => parseMcpResourceUri(uri) !== undefined,
    enclosingUris: enclosingMcpResourceUris,
    ensureMintable: ensureMcpResourceMintable,
  });

  // RFC 9728 Protected Resource Metadata, served PER ORG and PER SPACE — public
  // (outside `/api/*`). Points clients at this instance's OAuth authorization
  // server (served by the oidc module at /.well-known/oauth-authorization-server).
  //
  // Served at the path-insertion variant only
  // (`/.well-known/oauth-protected-resource/api/mcp/o/:org[/s/:space]`): RFC
  // 9728 §3.1 has a client derive the metadata URL by inserting the well-known
  // segment before the resource's path, and §3.3 requires the `resource` it
  // reads back to be the endpoint it started from. There is no bare well-known
  // — there is no single generic resource to describe.
  //
  // The advertised `resource` MUST be the canonical APP_URL-derived URI
  // (`getMcpOrgResourceUri` / `getMcpSpaceResourceUri`), NOT the request
  // origin: it is the exact string the client echoes back as the RFC 8707
  // `resource` at the token endpoint, where it must match an `oauth_resources`
  // row (also APP_URL-derived) and the resource-server audience check. Behind a reverse
  // proxy where the public origin differs from an internal request host, an
  // origin-derived value would silently break audience binding. Doc URLs derive
  // from the same APP_URL base so discovery stays consistent.
  //
  // `authorization_servers` MUST be the AS *issuer identifier*, not the bare
  // origin. Better Auth mounts the OAuth AS at `basePath: "/api/auth"` (see
  // `packages/db/src/auth.ts`), so every metadata document it serves
  // (`/.well-known/oauth-authorization-server`, `/api/auth/.well-known/openid-
  // configuration`) advertises `issuer = APP_URL/api/auth`. RFC 8414 §3.3
  // requires the `issuer` a client reads back to be byte-identical to the AS
  // identifier it started from; advertising the bare origin here made strict
  // clients (the claude.ai connector) reject discovery on issuer mismatch and
  // fail the whole OAuth handshake. Point at the real issuer.
  const describeResource = (c: Context<AppEnv>) => {
    const org = c.req.param("org");
    // The route only matches with an `:org` segment present, but Hono types the
    // param as optional — guard so the resource URI is never built from a
    // non-canonical id (and a malformed segment never resolves to a resource).
    if (!isCanonicalOrgId(org)) throw notFound("Organization not found");
    const space = c.req.param("space");
    if (space !== undefined && !SPACE_ID_RE.test(space)) throw notFound("Space not found");
    const appBase = getPublicAppOrigin();
    return c.json({
      resource: space ? getMcpSpaceResourceUri(org, space) : getMcpOrgResourceUri(org),
      authorization_servers: [`${appBase}/api/auth`],
      scopes_supported: [...MCP_SCOPES],
      bearer_methods_supported: ["header"],
      resource_documentation: `${appBase}/api/docs`,
    });
  };
  app.get(PRM_PATH, describeResource);
  app.get(PRM_SPACE_PATH, describeResource);

  // RFC 9728 §5.1: registered for the prefix of every org and space endpoint, it points at the
  // metadata of the one requested, so the token a client then asks for is bound to it.
  registerAuthChallenge(MCP_RESOURCE_PREFIX, ({ credentialPresented, path }) => {
    const resource = deriveMcpResourceUri(path);
    if (!resource) return undefined;
    return bearerChallenge(
      new APIError("UNAUTHORIZED", {
        message: "invalid access token",
        ...(credentialPresented ? { error: "invalid_token" } : {}),
      }),
      resource,
    );
  });

  // Rate-limit before the permission check so repeated probing (including by a
  // caller that will 403) is bounded too. Auth + audience binding run earlier
  // in the global pipeline, so the identity is already resolved here and an
  // audience-mismatched token was already rejected. Applied to both
  // POST paths.
  for (const path of [MCP_PATH, MCP_SPACE_PATH]) {
    app.use(path, rateLimitMcp(MCP_RATE_LIMIT_PER_MIN));
  }

  // Ahead of the space's entry: a role's refusal must not hide a missing scope, and a tool the
  // token cannot call is not declared to it, so later the call would name an unknown tool.
  const requireTokenScopes = async (c: Context<McpEnv>, next: () => Promise<void>) => {
    // Hono caches the body: the handler serves this same parse.
    const post = parseMcpPost(await c.req.arrayBuffer());
    c.set("mcpPost", post);
    const resource = deriveMcpResourceUri(c.req.path);
    const ceiling = c.get("scopeCeiling");
    if (!resource || !ceiling || !isResourceToken(c)) return next();
    if (scopesOfPost(post?.payload).every((scope) => ceiling.has(scope))) return next();
    // Every scope, as the 401 names them: a client asks for exactly what the challenge says, and
    // `mcp:read` alone would leave it read-only.
    const challenge = bearerChallenge(createInsufficientScopeError([...MCP_SCOPES]), resource);
    throw new ApiError({
      status: 403,
      code: "insufficient_scope",
      title: "Insufficient Scope",
      detail: `The access token lacks a scope this request needs. To lift this, ${REAUTHORIZE}`,
      ...(challenge ? { headers: { "WWW-Authenticate": challenge } } : {}),
    });
  };

  // `mcp` is a SPACE-level resource, and `/api/mcp` is not in
  // `SPACE_SCOPED_PREFIXES` — this endpoint pins an org, not a space. So it
  // resolves its own space and applies the caller's role in it through the same
  // helper the middleware uses (RBAC spec §4.3), BEFORE the guard below; org
  // permissions alone can never carry `mcp:read`, so without this the guard
  // could not pass for anyone.
  //
  // The org resolved by the pipeline is the one used, never the `:org` path
  // param (the space URL binds a credential carrying none to its own,
  // `confineToEndpointSpace`): the handler's own guard rejects a mismatch.
  const enterSpace = async (c: Context<McpEnv>, next: () => Promise<void>) => {
    // A live REST header: ignoring it would silently widen a connection meant
    // to be confined, so it is refused, as an undeclared tool argument is.
    if (c.req.header("X-Space-Id") !== undefined) {
      throw invalidRequest(
        "X-Space-Id is not read by the MCP endpoint: pin the connection to a space with its " +
          "URL, /api/mcp/o/<org>/s/<space>, or use the organization's URL to reach every space.",
        "X-Space-Id",
      );
    }
    const orgId = c.get("orgId");
    if (!orgId) return next();
    const pinned = pinnedSpaceIds(c);
    if (pinned.length > 0) {
      if (new Set(pinned).size > 1) {
        throw forbidden("The space in the URL is not the credential's space");
      }
      await enterSpaceById(c, pinned[0]!, orgId);
      return next();
    }
    // Org-wide: enter the space the call names; a request naming none
    // (initialize, server/discover, tools/list) enters any reachable one to pass the guard.
    const ceiling = c.get("scopeCeiling");
    const actor = getActor(c);
    const use = integrationUse(c);
    // A credential bound to a set of spaces may enter any of them (`enterableSpaces`): the
    // spaces its tools name, the skills it lists and the `space_id` it may send come from this
    // one list, and the request then reaches the one it entered.
    const reachable = await listReachableSpaces(c, orgId, (permissions, space) =>
      deriveMcpSurface(permissions, ceiling, actor, use, space),
    );
    const loop = issuingRun(c) ? c.get("authExtra") : undefined;
    const beforeAct = loop?.beforeMcpSpaceAct;
    const policy = {
      reachable,
      bounded: c.get("credentialSpaceIds") !== undefined,
      ceiling,
      orgPermissions: c.get("permissions"),
      originSpaceId: typeof loop?.originSpaceId === "string" ? loop.originSpaceId : undefined,
      beforeAct:
        typeof beforeAct === "function"
          ? (id: string) => Promise.resolve(beforeAct(id))
          : undefined,
    };
    const requested = await requestedSpaceId(c.get("mcpPost")?.payload, orgId, policy);
    // Admission alone needs one live MCP role. Prefer one granting invoke so a truly
    // organization-wide invocation can recheck its own grant there after admission.
    const chosen =
      reachable.find((s) => s.id === requested) ??
      reachable.find((s) => s.surface.invokes) ??
      reachable[0];
    if (!chosen) {
      throw forbidden(
        c.get("credentialSpaceIds") === undefined
          ? "You hold no role with MCP access in any space of this organization."
          : "You hold no role with MCP access in any space this credential reaches.",
      );
    }
    await enterSpaceById(c, chosen.id, orgId);
    // The admission's read is the one the guards apply: a role changed since
    // the listing must not leave the tools a wider surface than the routes.
    const permissions = c.get("permissions")!;
    const current = {
      ...chosen,
      role: toSpaceRoleReference(c.get("spaceRole")!).name,
      permissions,
      surface: deriveMcpSurface(permissions, ceiling, actor, use, c.get("space")!),
    };
    c.set("mcpOrgSpaces", {
      ...policy,
      reachable: reachable.map((s) => (s.id === current.id ? current : s)),
      current,
    });
    return next();
  };
  for (const path of [MCP_PATH, MCP_SPACE_PATH]) {
    app.use(path, requireTokenScopes);
    app.use(path, enterSpace);
    app.use(path, requireModulePermission("mcp", "read"));
  }

  const serveMcp = async (c: Context<McpEnv>) => {
    // Org guard. By here the global pipeline has resolved the caller's org into
    // `c.get("orgId")`: for a Bearer caller it was pinned from the token's MCP
    // audience (and the audience check already rejected a token for a
    // different org or space on this path); for an API-key/session caller it comes from
    // the key / X-Org-Id, or on the space URL from that URL for a credential carrying no org
    // (`confineToEndpointSpace`). Require the resolved org to equal the
    // `:org` path param so an API-key caller cannot reach a DIFFERENT org's
    // endpoint than the one its key authorises, and as defence in depth for
    // Bearer. Org membership itself was already enforced by org-context.
    const org = c.req.param("org");
    if (!isCanonicalOrgId(org)) throw notFound("Organization not found");
    if (c.get("orgId") !== org) {
      throw forbidden("This MCP endpoint serves a different organization than your credentials.");
    }

    const reqUrl = new URL(c.req.url);
    const origin = getPublicAppOrigin();
    // `?renders_cards=true` tags a client that renders connect offers and run cards
    // itself, is told when a run it launched ends, and is told its spaces apart from the
    // tools (the in-process chat): it changes what they say, never what they allow.
    // External MCP clients omit it.
    const rendersCards = reqUrl.searchParams.get("renders_cards") === "true";
    // Set by the space-entry middleware mounted on this exact path; absent
    // means the chain was rewired, not that the caller holds nothing.
    const permissions = c.get("permissions");
    if (!permissions) throw new Error("mcp: permissions missing on a guarded route");
    // A delegated credential's scopes; ceiling guards refuse what they omit.
    const ceiling = c.get("scopeCeiling");
    const authHeaders = forwardAuthHeaders(c.req.raw.headers);
    const orgSpaces = c.get("mcpOrgSpaces");
    // Set by the space-entry middleware above, which runs on this exact path
    // and cannot have been skipped: the org guard just proved `orgId` is set,
    // and that is the middleware's only early return.
    const scope: SpaceScope = { orgId: org, spaceId: c.get("space")!.id };
    // Dispatched calls re-enter the space this request entered, and stay confined to it on the
    // endpoint pinned to it and under a credential bound to a set of spaces (it acts in one
    // space per request, `callerReachableSpaces`), the org-path routes included.
    authHeaders.set("x-space-id", scope.spaceId);
    const spansSpaces = orgSpaces !== undefined && c.get("credentialSpaceIds") === undefined;
    // An in-process caller's launch origin (a chat's or a run's tool call) reaches every route a tool re-enters.
    const launchOrigin = dispatchOrigin(c);
    const send = (request: Request, pin?: DispatchPin) =>
      dispatchInProcess(request, { pin, origin: launchOrigin });
    const dispatch: Dispatch = spansSpaces
      ? (request) => send(request)
      : (request) =>
          send(request, {
            spaceId: scope.spaceId,
            ...(orgSpaces === undefined ? { endpoint: { orgId: org } } : {}),
          });
    // The caller identity + space scope for tools that call a service directly (the
    // file resource provider). Resolved the same way the in-process
    // sub-dispatch would, so direct and dispatched paths stay consistent.
    const actor = getActor(c);
    const run = issuingRun(c);
    // A conversation's message is served as its screen's own client; any other run launches with its
    // own `start_run` (`@appstrate/platform`), whose runs join its tree.
    const agentRun = run !== null && run.message === undefined;
    const audience: McpAudience = agentRun ? "run" : rendersCards ? "chat" : "client";

    // Audit + telemetry sink. The tool layer emits plain data; here we decide
    // what to do with it: structured telemetry for every tool call, and a
    // durable audit row for invoke_operation outcomes (the underlying route
    // self-audits its own mutation, but the MCP indirection is recorded
    // separately so the trail shows the call arrived via MCP). Reads
    // (search/describe) are metadata browsing and are not audited.
    //
    // Audit inserts are NOT awaited on the response path — every chat tool
    // call goes through here, and its two Hono passes would each pay the
    // insert's round-trip. The trail still survives a process recycle: the promise is handed
    // to `trackAudit`, and graceful shutdown (`lib/shutdown.ts`) drains the
    // registry before the DB connection closes. What is lost is only what a
    // hard kill would have lost anyway. The insert is itself best-effort and
    // never rejects (recordAudit swallows), and `recordAuditFromContext` reads
    // the context synchronously before its first await, so nothing here
    // depends on the request outliving the response (over SSE it runs after the handler returned).
    const observe: McpObserver = (event) => {
      const spaceId = event.operationSpaceId === undefined ? scope.spaceId : event.operationSpaceId;
      logger.info("mcp.tool_call", {
        requestId: c.get("requestId"),
        tool: event.tool,
        durationMs: Math.round(event.durationMs),
        operationId: event.operationId,
        method: event.method,
        path: event.path,
        status: event.status,
        runStatus: event.runStatus,
        outcome: event.outcome,
        shownCount: event.shownCount,
        deniedCount: event.deniedCount,
        // A search across spaces acted in none of them in particular.
        ...(event.spaceIds ? { spaceIds: event.spaceIds } : { spaceId }),
      });
      if (event.tool === "invoke_operation" && event.outcome === "invoked") {
        // `void`: deliberately off the response path — the rationale, and what
        // drains these before the process exits, is the comment above.
        void trackAudit(
          recordAudit(c, {
            action: "mcp.operation.invoked",
            resourceType: "mcp_operation",
            resourceId: event.operationId ?? null,
            spaceIdOverride: spaceId,
            after: {
              method: event.method ?? null,
              path: event.path ?? null,
              status: event.status ?? null,
              outcome: event.outcome,
              spaceId,
            },
          }),
        );
      }
    };

    // The disclosure tools are tenant-agnostic — the caller's org is fixed by
    // the endpoint + token audience and pinned by the org-context middleware,
    // and every in-process dispatch re-derives it the same way, so the tools
    // need no actor context. get_me likewise carries no actor context: it
    // dispatches in-process to /api/me/context, which resolves the caller from
    // the forwarded auth headers. The index is scoped to the caller's role.
    // `skills/*` and `resources/read` for `skill://` (SEP-2640), in every space this
    // connection reaches, each read with the caller's permissions in that space.
    const skillSpaces = orgSpaces?.reachable ?? [{ id: scope.spaceId, permissions }];
    const skills = buildSkillServer(
      servedSkillsContext(
        c,
        org,
        skillSpaces.map((space) => ({ spaceId: space.id, permissions: space.permissions })),
      ),
      skillSpaces.some((space) => operationIdGranted("listSkills", space.permissions, ceiling)),
    );
    const readOnlyToken = isResourceToken(c) && !ceilingAllows(c, "mcp:invoke");
    const toolCtx = {
      authorizeBundle: (bundle: Bundle) => authorizeBundlePackages(c, bundle),
      placeRootAs: (packageId: string, record?: (ids: readonly string[]) => Promise<boolean>) =>
        heldPlacementAuthority(c, packageId, scope.spaceId, record),
      recordAudit: (event: ContextAuditInput, spaceId: string) =>
        recordAudit(c, { ...event, spaceIdOverride: spaceId }),
      requestId: c.get("requestId"),
      followRunTranscript: (runId: string, onEntry: (entry: PublicTranscriptEntry) => void) =>
        followRunTranscript(
          {
            scope,
            actor,
            permissions,
            ceilingAllows: (permission) => ceilingAllows(c, permission),
          },
          runId,
          onEntry,
        ),
      origin,
      permissions,
      ceiling,
      readOnlyToken,
      authHeaders,
      dispatch,
      observe,
      actor,
      scope,
      fileAccess: () => requestFileAccess(c),
      audience,
      orgSpaces: orgSpaces && {
        ...orgSpaces,
        dispatchIn: spaceDispatcher(orgSpaces, send, !spansSpaces),
      },
      // `search`, `describe` and `read` reach skills through the Skills extension's own reader.
      skills,
      ...(calledByLoop(c)
        ? { addableIntegrations: () => readAddableIntegrations(c, run?.id) }
        : {}),
    };
    const held = orgSpaces
      ? unionSurface(orgSpaces.reachable)
      : deriveMcpSurface(permissions, ceiling, actor, integrationUse(c), c.get("space")!);
    const surface = agentRun ? { ...held, runs: false, composes: false } : held;
    const tools = buildMcpTools(toolCtx, surface);
    // `resources/read` for `appfile://file_xxx` — resolves through the same
    // forwarded-auth in-process dispatch as the tools (files are NOT listed
    // under `resources/list`; they surface only via `resource_link`).
    const files = buildFileResourceProvider(toolCtx);
    const resources: AppstrateResourceProvider = {
      read: (uri, extra) =>
        uri.startsWith(SKILL_URI_PREFIX) ? skills.read(uri) : files.read(uri, extra),
    };
    // One launch prompt per runnable agent, in every space this connection reaches.
    const prompts = buildAgentPromptProvider({
      origin,
      authHeaders,
      dispatchIn: toolCtx.orgSpaces?.dispatchIn ?? (() => dispatch),
      spaces: orgSpaces?.reachable ?? [
        { id: scope.spaceId, name: c.get("space")!.name, surface, permissions },
      ],
      namesSpace: orgSpaces !== undefined,
    });
    const tasks = surface.runs ? buildRunTaskStore(toolCtx, surface) : undefined;
    // Any audit insert the tool layer triggered is already tracked (see
    // `observe` above) and flushed at shutdown, not here.
    return serveDualEraPost(
      {
        tools,
        serverInfo: { name: "appstrate", version: MCP_SERVER_VERSION },
        options: {
          instructions: buildServerInstructions(
            permissions,
            ceiling,
            surface,
            audience,
            orgSpaces,
            readOnlyToken,
            run?.asksQuestions,
          ),
          resources,
          skills: skills.provider,
          prompts,
          tasks,
        },
        request: c.req.raw,
        body: await c.req.arrayBuffer(),
        post: c.get("mcpPost") ?? null,
      },
      logger,
    );
  };
  app.post(MCP_PATH, serveMcp);
  app.post(MCP_SPACE_PATH, serveMcp);

  // The stateless transport serves no standalone server→client SSE stream
  // (GET) and has no session to terminate (DELETE), so POST is the only
  // meaningful verb. Reject everything else with 405 + `Allow: POST` rather
  // than letting the SDK open a dangling GET SSE stream that never receives a
  // message. Auth still runs first (global pipeline), so an unauthenticated
  // request of any verb is rejected with 401 before reaching here.
  const notAllowed = () => {
    throw methodNotAllowed(["POST"]);
  };
  app.all(MCP_PATH, notAllowed);
  app.all(MCP_SPACE_PATH, notAllowed);

  return app;
}
