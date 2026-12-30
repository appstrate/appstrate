// SPDX-License-Identifier: Apache-2.0

/**
 * Registry mapping OpenAPI response schemas to the `@appstrate/shared-types`
 * interface they are supposed to mirror, consumed by verify-openapi step #7
 * ("Shared-Type ↔ OpenAPI Response Required-Field Comparison").
 *
 * The check asserts that every field a shared-type marks **required** is also
 * marked required in the matching OpenAPI response schema (for fields the spec
 * declares as properties). It catches the "spec marks a response field optional
 * that the consuming type marks required" class of drift — the frontend trusts
 * the generated type and reads `.x` unconditionally, but the spec permits the
 * server to omit it.
 *
 * SEEDING POLICY: only pairs with **zero** current violations belong here, so
 * the gate is green on day one. Expand it schema-by-schema as response schemas
 * are tightened to match their types.
 *
 * Each entry targets either:
 *   - a named component schema (`specSchemaName`), resolved from
 *     `components.schemas[name]`, or
 *   - an inline response schema (`path` + `method` + `status`), resolved from
 *     `paths[path][method].responses[status].content["application/json"].schema`.
 */

import { assistantSchemas } from "./assistant-schemas.ts";
import { responseSchemas, sseEventSchemas } from "./sse-events.ts";

type ResponseTypeEntry = {
  /** Named component schema under `components.schemas`. Mutually exclusive with path/method/status. */
  specSchemaName?: string;
  /** Inline response: spec path (e.g. "/api/agents/{scope}/{name}/run-size"). */
  path?: string;
  /** Inline response: HTTP method (lowercase). */
  method?: string;
  /** Inline response: status code (e.g. "200"). */
  status?: string;
  /** Exported interface name in `@appstrate/shared-types`. */
  sharedTypeName: string;
  /** Human-readable label used in the verifier's per-entry output. */
  description: string;
};

export const responseTypeRegistry: ResponseTypeEntry[] = [
  {
    specSchemaName: "EndUserObject",
    sharedTypeName: "EndUserInfo",
    description: "EndUserObject ↔ EndUserInfo",
  },
  {
    specSchemaName: "IntegrationAgentResolution",
    sharedTypeName: "IntegrationAgentResolution",
    description: "IntegrationAgentResolution (bulk readiness integrations[].resolution)",
  },
  {
    specSchemaName: "Run",
    sharedTypeName: "EnrichedRun",
    description: "Run ↔ EnrichedRun (every run response is enriched via mapEnrichedRun)",
  },
  {
    specSchemaName: "Schedule",
    sharedTypeName: "EnrichedSchedule",
    description: "Schedule ↔ EnrichedSchedule (every schedule response is actor-enriched)",
  },
  // --- Package domain ---
  { specSchemaName: "AgentDetail", sharedTypeName: "AgentDetail", description: "AgentDetail" },
  {
    specSchemaName: "AgentListItem",
    sharedTypeName: "AgentListItem",
    description: "AgentListItem",
  },
  {
    specSchemaName: "OrgPackageItem",
    sharedTypeName: "OrgPackageItem",
    description: "OrgPackageItem",
  },
  {
    specSchemaName: "IntegrationIndexItem",
    sharedTypeName: "IntegrationIndexItem",
    description: "IntegrationIndexItem",
  },
  {
    specSchemaName: "OrgPackageItemDetail",
    sharedTypeName: "OrgPackageItemDetail",
    description: "OrgPackageItemDetail",
  },
  { specSchemaName: "PackageHome", sharedTypeName: "PackageHome", description: "PackageHome" },
  {
    specSchemaName: "AgentVersion",
    sharedTypeName: "VersionListItem",
    description: "AgentVersion ↔ VersionListItem",
  },
  {
    specSchemaName: "PackageVersionDetail",
    sharedTypeName: "VersionDetailResponse",
    description: "PackageVersionDetail ↔ VersionDetailResponse",
  },
  // --- Org resources ---
  {
    specSchemaName: "OrgModel",
    sharedTypeName: "OrgModelInfo",
    description: "OrgModel ↔ OrgModelInfo",
  },
  {
    specSchemaName: "ModelConfig",
    sharedTypeName: "ModelConfigInfo",
    description: "ModelConfig ↔ ModelConfigInfo",
  },
  {
    specSchemaName: "ModelProviderCredential",
    sharedTypeName: "ModelProviderCredentialInfo",
    description: "ModelProviderCredential ↔ ModelProviderCredentialInfo",
  },
  { specSchemaName: "ApiKeyInfo", sharedTypeName: "ApiKeyInfo", description: "ApiKeyInfo" },
  {
    specSchemaName: "SpaceObject",
    sharedTypeName: "SpaceInfo",
    description: "SpaceObject ↔ SpaceInfo",
  },
  {
    specSchemaName: "SpaceSweepResult",
    sharedTypeName: "SpaceSweepResult",
    description: "SpaceSweepResult ↔ SpaceSweepResult",
  },
  {
    specSchemaName: "SpaceMemberObject",
    sharedTypeName: "SpaceMember",
    description: "SpaceMemberObject ↔ SpaceMember",
  },
  {
    specSchemaName: "SpacePackage",
    sharedTypeName: "SpacePackage",
    description: "SpacePackage",
  },
  // Inline run-config response — the CLI's only source for the per-space model /
  // generation / stored input layer. Unregistered, the
  // shared-type was free to mark `generation` and `input` optional while the
  // spec required them, which is exactly the drift this step exists to catch.
  {
    path: "/api/spaces/{id}/packages/{scope}/{name}/run-config",
    method: "get",
    status: "200",
    sharedTypeName: "ResolvedRunConfig",
    description: "GET .../run-config 200 ↔ ResolvedRunConfig",
  },
  {
    specSchemaName: "IntegrationPin",
    sharedTypeName: "IntegrationPin",
    description: "IntegrationPin",
  },
  {
    path: "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}",
    method: "get",
    status: "200",
    sharedTypeName: "OrgIntegrationPinView",
    description: "GET org integration pin ↔ OrgIntegrationPinView",
  },
  {
    specSchemaName: "ReachAccess",
    sharedTypeName: "ReachAccessWire",
    description: "ReachAccess ↔ ReachAccessWire (package, OAuth client and connection access)",
  },
  // Inline oauth-client response (create 201 / update 200) — both return the
  // secret-stripped public client via `toPublicClient`. Registered so the
  // shared-type's `id` (+ the rest) can't drift back out of the spec.
  {
    path: "/api/integrations/{packageId}/auths/{authKey}/oauth-clients",
    method: "post",
    status: "201",
    sharedTypeName: "IntegrationOAuthClient",
    description: "POST .../oauth-clients 201 ↔ IntegrationOAuthClient",
  },
  {
    path: "/api/integrations/{packageId}/oauth-clients/{clientId}",
    method: "patch",
    status: "200",
    sharedTypeName: "IntegrationOAuthClient",
    description: "PATCH .../oauth-clients/{clientId} 200 ↔ IntegrationOAuthClient",
  },
  // Inline connection response (import-connection 200) — the PR added `client_ref`
  // to both the schema and the type; register so they stay locked together.
  {
    path: "/api/integrations/{packageId}/auths/{authKey}/connect/fields",
    method: "post",
    status: "200",
    sharedTypeName: "IntegrationConnection",
    description: "POST .../connect/fields (import) 200 ↔ IntegrationConnection",
  },
  { specSchemaName: "TestResult", sharedTypeName: "TestResult", description: "TestResult" },
  // --- Organization ---
  {
    specSchemaName: "Organization",
    sharedTypeName: "OrganizationWithRole",
    description: "Organization ↔ OrganizationWithRole",
  },
  {
    specSchemaName: "OrgInvitationInfo",
    sharedTypeName: "OrgInvitation",
    description: "OrgInvitationInfo ↔ OrgInvitation",
  },
  {
    specSchemaName: "SpaceAssignment",
    sharedTypeName: "SpaceAssignment",
    description: "SpaceAssignment ↔ SpaceAssignment (org_invitations.space_assignments entry)",
  },
  {
    specSchemaName: "OrgMember",
    sharedTypeName: "OrganizationMember",
    description: "OrgMember ↔ OrganizationMember",
  },
  {
    specSchemaName: "OrgMemberSpace",
    sharedTypeName: "OrganizationMemberSpace",
    description: "OrgMemberSpace ↔ OrganizationMemberSpace (OrgMember.spaces entry)",
  },
  { specSchemaName: "OrgSettings", sharedTypeName: "OrgSettings", description: "OrgSettings" },
  // --- Module wire shapes (faithful shared-type twins; already aligned) ---
  {
    specSchemaName: "WebhookObject",
    sharedTypeName: "WebhookInfo",
    description: "WebhookObject ↔ WebhookInfo",
  },
  {
    specSchemaName: "SmtpConfigView",
    sharedTypeName: "SmtpConfigView",
    description: "SmtpConfigView",
  },
  {
    specSchemaName: "SocialProviderView",
    sharedTypeName: "SocialProviderView",
    description: "SocialProviderView",
  },
];

/**
 * Component schemas that have NO `@appstrate/shared-types` consumer and are
 * therefore not subject to the step-7 required-field comparison. The coverage
 * check in verify-openapi fails if a component schema is neither registered
 * above nor listed here — so a new response schema can't silently escape the
 * gate. Each entry carries the reason it has no shared-type twin.
 */
export const EXEMPT_SCHEMAS: Record<string, string> = {
  // SSE frame data, derived from the Zod schema the server validates it with (`sse-events.ts`);
  // `openapi-sse-events.test.ts` holds each equal to that schema.
  ...Object.fromEntries(
    Object.keys(sseEventSchemas).map((name) => [
      name,
      "SSE frame data derived from its Zod schema",
    ]),
  ),
  // The bodies of the Responses API: OpenAI's wire format, derived from the Zod schemas its types
  // are inferred from (`services/responses/schema.ts`).
  ...Object.fromEntries(
    Object.keys(responseSchemas).map((name) => [
      name,
      "OpenAI's wire format, derived from its Zod schema",
    ]),
  ),
  // Manifest schemas: generated by `@appstrate/core/schemas` from the validators the server
  // applies (`openapi/manifest-schemas.ts`), no hand-written shared-type.
  AgentManifest: "Generated from the agent manifest validator, not a shared-type",
  InlineAgentManifest: "Generated from the agent manifest validator, not a shared-type",
  SkillManifest: "Generated from the skill manifest validator, not a shared-type",
  IntegrationManifest: "Generated from the integration manifest validator, not a shared-type",
  // Read through the types generated from these schemas; `assistant.test.ts` holds the answers to them.
  ...Object.fromEntries(
    Object.keys(assistantSchemas).map((name) => [name, "No shared-type: the web reads this one"]),
  ),
  OrgWebhookInput: "Request body, compared with its Zod schema by verify-openapi §4",
  SpaceWebhookInput: "Request body, compared with its Zod schema by verify-openapi §4",
  AgentSkillRef: "AFPS dependency sub-object embedded in AgentDetail.dependencies",
  AgentInputSettings:
    "Request+response body of PUT /agents/{scope}/{name}/input-settings; the SPA reads the same two fields off AgentDetail.input, which IS registered",
  FileConstraintsMap: "AFPS schema-wrapper sub-schema (structural map)",
  RunListRow:
    "`Run` without its three detail-only fields and with only `id` guaranteed (`?fields=` projection of the run lists); its properties are Run's, which IS registered",
  UIHintsMap: "AFPS schema-wrapper sub-schema (structural map)",
  // Error + auth/credential wire with no SPA shared-type consumer.
  ProblemDetail: "RFC 9457 error envelope; never read through a shared-type",
  IntegrationScopeSet:
    "organization scope set of an integration auth; the SPA consumes the generated spec type",
  ConnectionRequestCandidate:
    "member a connection request can be addressed to; the SPA consumes the generated spec type",
  ConnectionRequest:
    "connection request with its recipients' derived state; the SPA consumes the generated spec type",
  RoleObject:
    "space-role listing wire (presets from code + `space_roles` rows projected onto one shape); the roles page consumes the generated spec type",
  RoleVocabularyGroup:
    "permission-picker payload derived from the live catalog (`spaceLevelVocabulary`); no persisted row and no shared-type",
  SpaceMemberAssignment:
    "bare write acknowledgement of POST/PATCH /spaces/{id}/members echoing the assignment; the page re-reads SpaceMemberObject, which IS registered",
  SpaceMemberRemoval:
    "single-field acknowledgement of DELETE /spaces/{id}/members/{userId}; the page re-reads SpaceMemberObject, which IS registered",
  ResolutionFieldError: "ProblemDetail.errors[] item; never read through a shared-type",
  ConnectionResolutionItem:
    "ResolutionFieldError narrowed to the 409 resolution codes; canonical type in @appstrate/core/api-errors, no shared-type",
  ConnectionResolutionWarning:
    "ResolutionFieldError narrowed to the warning codes; canonical type in @appstrate/core/api-errors, no shared-type",
  RunLaunchWarning:
    "ResolutionFieldError narrowed to RUN_LAUNCH_WARNING_CODES (@appstrate/core/integration) on `field: skills` or `skills.<id>`; a `warnings[]` item, no shared-type",
  MissingIntegrationConnectionProblem:
    "ProblemDetail narrowed to `missing_integration_connection`; RFC 9457 envelope, never read through a shared-type",
  AgentNotActiveInSpaceProblem:
    "ProblemDetail narrowed to `agent_not_active_in_space`; RFC 9457 envelope, never read through a shared-type",
  ConnectionPinnedProblem:
    "ProblemDetail narrowed to `connection_pinned`; RFC 9457 envelope, never read through a shared-type",
  InlineRunNotAllowedProblem:
    "ProblemDetail narrowed to `inline_run_not_allowed_in_space`; RFC 9457 envelope, never read through a shared-type",
  ActiveInSpaces:
    "`active_in_spaces` extension of the launch and inline-run refusals, built by lib/launch-spaces.ts; never read through a shared-type",
  LaunchWarnings:
    "`warnings` envelope merged by allOf into the launch success bodies; its items are ConnectionResolutionWarning or RunLaunchWarning, no shared-type",
  ActivationWarnings:
    "`warnings` envelope merged by allOf into the activation and share success bodies (PackageAccess carries it inline); its items are ActivationWarning, no shared-type",
  ActivationWarning:
    "ResolutionFieldError narrowed to `integration_not_active` | `integration_not_offered` plus the agent's `required` flag; built by activationWarningsIn in services/space-packages.ts and offerClosureWarnings in services/package-org-offers.ts, no shared-type",
  StartRunResult:
    "MCP `start_run` structuredContent and outputSchema; projected by @appstrate/core/start-run-client, no shared-type",
  StartRunPending: "StartRunResult branch for `done: false`; no shared-type",
  StartRunTerminal: "StartRunResult branch for `done: true`; no shared-type",
  // Canonical TS shape: `AskedQuestion` in @appstrate/core/question.
  AskedQuestion: "a question of a StartRunTerminal or a Run `question`; no shared-type",
  // Canonical TS shape: `QuestionAnswer` in @appstrate/core/question.
  QuestionAnswer: "an answer in the body of `answerRun` or a Run `question`; no shared-type",
  // Canonical TS shape: `HandoffStep` in services/connect/provisioning.ts.
  HandoffCommandStep: "handoff command step; derived from a credential bundle, no shared-type",
  HandoffValueStep: "handoff value step; derived from a credential bundle, no shared-type",
  HandoffStep: "handoff step union; derived from a credential bundle, no shared-type",
  ModelGenerationSettings:
    "embedded request/response value object; canonical runtime type lives in @appstrate/core",
  ModelGenerationCapabilities:
    "embedded model-catalog value object; canonical runtime type lives in @appstrate/core",
  ModelCostTier:
    "embedded model-cost value object; canonical runtime type lives in @appstrate/core",
  TokenUsage:
    "embedded token-usage value object; canonical runtime type lives in @appstrate/afps-shared",
  TokenUsageTier:
    "embedded token-usage value object; canonical runtime type lives in @appstrate/afps-shared",
  AgentConnectionReadiness:
    "bulk agent connection-readiness envelope; SPA uses the generated spec type (integrations[].resolution is the registered IntegrationAgentResolution)",
  OAuthClientObject: "OIDC oauth-admin wire; no shared-type (SPA uses the generated spec type)",
  AccessGrant: "OIDC access-grants wire; no shared-type (SPA uses the generated spec type)",
  OrgAccessGrant: "OIDC access-grants wire; no shared-type (SPA uses the generated spec type)",
  OAuthClientWithSecret: "OIDC client-create wire; no shared-type",
  IntegrationCredentialsResponse: "sidecar↔platform credential-proxy wire; no SPA consumer",
  User: "Better-Auth-shaped minimal user; no shared-type",
  ProfileBatchItem: "profiles/batch list item; SPA uses the generated spec type",
  LibraryPackageList: "SPA consumes components['schemas']['LibraryPackageList'] directly",
  PackagePlacement:
    "LibraryPackageList item sub-object; read through LibraryPackageList's generated spec type",
  PackageAvailability:
    "package detail sub-object (integration, agent, skill); mirrored by the optional `availability` of the AgentDetail / OrgPackageItemDetail shared-types",
  PackageShare:
    "share-audience wire projected by `listPackageShares` (team spaces only); no persisted row shape and no shared-type — the SPA consumes the generated spec type",
  PackageAccess:
    "flat answer of `PUT …/access` (ReachAccess + warnings); no persisted row shape and no shared-type — the SPA consumes the generated spec type",
  ConnectionAudience:
    "read-only projection of `connectionAudience` (team spaces and the people reaching them); no persisted row shape and no shared-type — the SPA consumes the generated spec type",
  OrgDetail: "composite org-detail response (members+invitations+settings); no single shared-type",
  // Drizzle-derived types whose shared-type shape intentionally diverges from
  // the wire (Date vs ISO string / joined-resource shape) — the SPA consumes
  // the generated spec type, not the shared-type.
  UserProfile:
    "shared-type is the Drizzle profiles row (Date, displayName); wire is the joined {id,language,email,name} resource",
  // @appstrate/module-chat wire DTOs. The module owns no tables of its own as a
  // shared-type export (chat_sessions/chat_messages are core schema), and these
  // are hand-shaped wire envelopes (ISO timestamps, opaque message content) the
  // chat UI consumes via the generated spec type — not a Drizzle shared-type.
  ChatSession:
    "module-chat wire DTO; ISO timestamps, no shared-type (UI uses the generated spec type)",
  ChatSessionDetail: "module-chat wire DTO; a ChatSession with its path and usage, no shared-type",
  AgentConversation: "module-chat wire DTO; a conversation with an agent, no shared-type",
  ChatCommands: "module-chat wire DTO; the composer's `/` menu, no shared-type",
  ChatSessionIntegration:
    "module-chat wire DTO; an integration a conversation reached, no shared-type",
  // @appstrate/module-billing billing wire DTOs. The module keeps a Drizzle schema
  // of its own (packages/module-billing/drizzle/schema.ts), so none of these has a
  // shared-type in this repo at all; the dashboard consumes the generated spec
  // type.
  BillingAccount: "module-billing billing wire DTO; the row lives in a table of the module's own",
  BillingPlan: "module-billing plan catalog wire DTO, built from `config.ts`; no persisted row",
  BillingUpgradePlan:
    "module-billing BillingPlan narrowed to the plans checkout accepts; an allOf intersection, no persisted row",
  BillingCheckoutPlanId:
    "module-billing checkout plan-id enum shared by the request body and `upgrades[].id`",
  BillingManager:
    "module-billing billing-manager wire DTO; the row lives in a table of the module's own",
  BillingManagerList: "module-billing list envelope around BillingManager",
  BillingContact:
    "module-billing billing-contact wire DTO; the row lives in a table of the module's own",
  // File-explorer wire DTOs. Derived from ZIP entries, not from any table, so
  // there is no Drizzle shared-type to compare against; the canonical TS shape
  // lives in apps/api/src/services/package-files.ts and the SPA reads the
  // generated spec type.
  PackageFileEntry: "artifact file-index item derived from ZIP entries; no shared-type",
  PackageFileIndex: "artifact file-index envelope; SPA uses the generated spec type",
  PackageFileWriteEntry:
    "draft-tree write op; a REQUEST shape, compared against its Zod schema by step 4, not a response",
  PackageFileDeleteEntry:
    "draft-tree delete op; a REQUEST shape, compared against its Zod schema by step 4, not a response",
  PackageFileMoveEntry:
    "draft-tree move op; a REQUEST shape, compared against its Zod schema by step 4, not a response",
  PackageFileWriteOperation:
    "draft-tree edit union; a REQUEST shape, compared against its Zod schema by step 4, not a response",
};

/**
 * Accepted spec-optional-but-type-required fields, keyed by `specSchemaName`
 * or inline `path`. Each listed field is a deliberate, reviewed exception:
 * the shared-type marks it required but the spec intentionally leaves it
 * optional. Keep every entry justified with a comment.
 *
 * This register and {@link KNOWN_REVERSE_DRIFT} are both checked for LIVENESS
 * on every run: a key that resolves to no `responseTypeRegistry` entry, and a
 * field that suppressed no finding, each fail verify-openapi. An entry whose
 * drift is gone stops recording a divergence and starts pre-approving whatever
 * lands at that name next — the same argument `GRANDFATHERED` makes in
 * `scripts/verify-no-migration-dml.ts`, applied one notch tighter because these
 * two describe files that are still edited.
 */
export const KNOWN_DRIFT: Record<string, string[]> = {
  // OrganizationMember requires `orgId`, but the OrgMember response schema does
  // not echo it per-member — org scope is implied by the parent OrgDetail
  // resource / the route's :orgId path param.
  OrgMember: ["orgId"],
};

/**
 * The mirror register: fields the spec marks **required** while the shared-type
 * marks them **optional**, keyed the same way as {@link KNOWN_DRIFT}.
 *
 * This direction is harmless on the wire — the server sends the field either
 * way — which is why it went unnoticed for so long. It is not harmless in the
 * type, because an optional member is a standing invitation to write a
 * `?? fallback` branch for a case the server cannot produce. `ResolvedRunConfig`
 * carried exactly that: `generation?` and `input?` annotated "Optional for
 * compatibility with older servers", against a spec that required both and a
 * CLI that has no version negotiation to make the tolerance mean anything.
 *
 * An entry here is one of exactly two things, and it must say which:
 *   1. a legitimate asymmetry — a consumer is RIGHT to treat a guaranteed field
 *      as absent-able, for a stated structural reason; or
 *   2. a real finding this PR did not fix, with the fix named and the reason it
 *      was deferred.
 * Recording (2) as if it were (1) would make this register the same kind of
 * inaccurate claim the check exists to catch, so the distinction is the point.
 *
 * A field the type does not declare at all is not drift and needs no entry: the
 * check fires only on a member the type says may be absent — `x?: T` or
 * `x: T | undefined`, which it reads as the same fact. A `| null` member is not
 * one of those: it guarantees the key and only permits an empty value.
 */
export const KNOWN_REVERSE_DRIFT: Record<string, string[]> = {};
