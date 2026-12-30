// SPDX-License-Identifier: Apache-2.0

import { MODEL_ERROR_CATEGORIES, MODEL_ERROR_REASONS } from "@appstrate/core/model-error";
import {
  MODEL_CONFIG_PROVIDED_BY,
  orgRoleEnum,
  packageSourceValues,
  packageTypeValues,
  RUN_SIZES,
  runOriginValues,
  scheduleDisabledReasonValues,
} from "@appstrate/db/schema";
import { MODEL_CREDENTIAL_OWNERS, MODEL_PAYERS } from "@appstrate/core/model-payer";
import { SANDBOX_EGRESS_MODES } from "@appstrate/core/sandbox-egress";
import { ANSWER_TEXT_MAX_CHARS } from "@appstrate/core/question";
import { runStatusValues } from "@appstrate/core/run-status";
import { NEEDS_RECONNECTION_RECORD_PROPERTIES } from "./needs-reconnection-record.ts";
import { API_ACCESS_PROPERTIES, assistantSchemas } from "./assistant-schemas.ts";
import { extensibleEnum } from "./extensible-enum.ts";
import { manifestSchemas } from "./manifest-schemas.ts";
import {
  START_RUN_RESUME_INSTRUCTION,
  RUN_RESULT_INLINE_MAX_BYTES,
} from "@appstrate/core/start-run-client";
import {
  SPACE_ROLE_ID_REGEX,
  SPACE_ROLE_PRESETS,
  SPACE_VISIBILITIES,
} from "@appstrate/core/permissions";
import { MODEL_INPUT_MODALITIES } from "@appstrate/core/module";
import {
  MODEL_REASONING_LEVELS,
  MODEL_REASONING_OFF_BEHAVIOURS,
  modelCapabilitySupportSchema,
} from "@appstrate/core/model-generation";
import { MAX_TOKEN_USAGE_TIERS, TOKEN_USAGE_COUNTERS } from "@appstrate/afps-shared/token-usage";
import { SPACE_ID_RE } from "@appstrate/db/ids";
import {
  APPEARANCE_COLORS,
  ICON_IMAGE_MAX_BYTES,
  ICON_IMAGE_MAX_SIZE,
  ICON_IMAGE_TYPES,
} from "@appstrate/core/appearance";
import {
  CONNECTION_RESOLUTION_ERROR_CODES,
  CONNECTION_RESOLUTION_SOURCES,
  GOVERNANCE_LEVELS,
  CONNECTION_SCOPE_FITS,
  INSUFFICIENT_SCOPES_REMEDIES,
  CONNECTION_RESOLUTION_WARNING_CODES,
  RUN_LAUNCH_WARNING_CODES,
  READINESS_ERROR_CODES,
  CONNECT_FLOW_CODES,
  INTEGRATION_MANIFEST_FAILURE_CODES,
  MAX_CONNECTIONS_PER_INTEGRATION,
  MISSING_INTEGRATION_CONNECTION_CODES,
  OVERRIDE_REFUSAL_CODES,
} from "@appstrate/core/integration";
import {
  connectionActionsSchema,
  connectionIdSetJsonSchema,
  connectionScopeSchema,
  originSpaceIdSchema,
  sharedHereSchema,
  sharedSpaceIdsSchema,
  connectionAccessPropSchema,
  spaceIdSchema,
} from "./paths/integrations.ts";
import { responseSchemas, sseEventSchemas } from "./sse-events.ts";

const ORG_ROLES = [...orgRoleEnum.enumValues];
const MODEL_CONFIG_CONNECTION_STATES = [
  "active",
  "needs_reconnection",
  "suspended",
  "none",
] as const;

const REACH_ACCESS = {
  type: "object",
  additionalProperties: false,
  required: ["all_team_spaces", "space_ids"],
  description:
    "The complete access of a package, an OAuth client or a connection: the team axis and the team spaces chosen one by one. A personal space is never listed: it is derived at read time from the teams of its owner (an OAuth client reaches it when a team space where the owner may run agents is reached, a package when the owner also reads it there; a connection never does). `PUT …/access` takes and answers exactly this; every field is required, and an unknown field is a 400. `space_ids` must be empty while `all_team_spaces` is true (400 `validation_failed` on `space_ids` otherwise): the axis covers every team space.",
  properties: {
    all_team_spaces: {
      type: "boolean",
      description: "Whether every team space is reached, present and future.",
    },
    space_ids: {
      type: "array",
      items: { type: "string", minLength: 1 },
      uniqueItems: true,
      description:
        "The team spaces chosen one by one (`spc_…`): unique (a repeat is a 400), never the home, empty while `all_team_spaces` is true. A write takes them in any order; a read lists them by id. A space the caller cannot see is not listed in a read, and is kept by a write while the team axis stays off.",
    },
  },
} as const;

const activationWarningsSchema = {
  type: "object",
  required: ["warnings"],
  properties: {
    warnings: {
      type: "array",
      description:
        "Always present. `[]` when there is nothing to report, and for a package that is not an agent.\n\nAfter an access change of an agent (`PUT …/access`):\n\n- `integration_not_offered`: one item per declared integration that is not offered while the agent is, and not active by default;\n- `integration_not_active`: for each space the call added and switched on, one item per declared integration that is not active there (`message` names the space).\n\nOtherwise, when an agent is left switched on in the space: one item per declared integration not active there, judged on what a launch with `version` omitted runs.\n\nNo item for a placement left off, or on a share whose caller may not activate in the target.\n\nNothing is activated for you, and the agent stays active. To activate an integration, `POST /api/spaces/{id}/packages` with its `packageId`; this opens its credentials to the space.",
      items: { $ref: "#/components/schemas/ActivationWarning" },
    },
  },
} as const;

/** Custom space-role id pattern, the server's own `srl_`+UUID rule. */
export const SPACE_ROLE_ID_PATTERN = SPACE_ROLE_ID_REGEX.source;

/** The wire reference to one space role: exactly one of `preset_role` / `custom_role_id`, never a bare string. */
export const SPACE_ROLE_REFERENCE_ONE_OF = [
  {
    type: "object",
    required: ["preset_role"],
    properties: { preset_role: { type: "string", enum: [...SPACE_ROLE_PRESETS] } },
    additionalProperties: false,
  },
  {
    type: "object",
    required: ["custom_role_id"],
    properties: { custom_role_id: { type: "string", pattern: SPACE_ROLE_ID_PATTERN } },
    additionalProperties: false,
  },
];

/** A role as responses serve it: the reference plus the role's display `name` (a preset's is its key). */
const SPACE_ROLE_NAMED_REFERENCE_ONE_OF = SPACE_ROLE_REFERENCE_ONE_OF.map((ref) => ({
  ...ref,
  required: [...ref.required, "name"],
  properties: { ...ref.properties, name: { type: "string" } },
}));

const TOKEN_USAGE_COUNTER_PROPERTIES = Object.fromEntries(
  TOKEN_USAGE_COUNTERS.map((counter) => [counter, { type: "integer", minimum: 0 }]),
);

/**
 * The org-settings members, shared by the READ component (`OrgSettings`, below)
 * and the CLOSED write body of `PATCH /api/orgs/{orgId}/settings`
 * (`openapi/paths/organizations.ts`).
 *
 * The two cannot be one schema: `orgSettingsPatchSchema`
 * (`services/organizations.ts`) is `.strict()`, so an unknown key on the write
 * is a 400 — while `getOrgSettings` CASTS the JSONB column and returns it
 * verbatim, so the READ genuinely can carry keys this document does not name.
 * Closing the shared component would publish that read as a promise the server
 * does not keep. Sharing the PROPERTIES instead is what keeps the two halves
 * from drifting on the descriptions. The READ is parsed through
 * `orgSettingsReadSchema`.
 */
/**
 * The `via` / `state` / `shared_by` group of a placement, on `PackagePlacement`
 * (one cell of the library map) and `PackageAvailability` (the same cell, read
 * for the current space). ONE definition, like `PACKAGE_HOME_PROPERTIES`.
 */
/** The verdict array of a package's access (`PUT …/access`): the one vocabulary the library entry and `availability` share. */
const PACKAGE_ACCESS_ACTIONS = {
  type: "array",
  items: { type: "string", enum: ["set_axis", "choose_spaces"] },
} as const;

const PACKAGE_PLACEMENT_STATE_PROPERTIES = {
  via: {
    type: "string",
    enum: ["home", "shared", "system", "organization"],
    description:
      "WHY the package is placed here: `system` (a built-in package, readable in every space), `home` (this space owns it and governs its draft), `shared` (a `space_packages` row places it here, outside its home), `organization` (an offer to the organization reaches this space, and it holds no row of its own or only one that decides about the offer — switched off or configured there). A built-in integration activated solely by the organization offer also reports `organization`.",
  },
  state: {
    type: "string",
    enum: ["active", "inactive", "none"],
    description:
      "Whether this space runs the package.\n\n" +
      "- `active`: it does.\n" +
      "- `inactive`: it is switched off here, or was placed by somebody who could not switch it on here. Its model and input settings in this space are kept.\n" +
      "- `none`: it is not placed here, it is not active by default, and no offer to the organization reaches this space.\n\n" +
      'A placement in the space always decides, even for a system package. Without one, a package is active when it is active by default (`source: "system"`, and for an integration only those built into the platform\'s runtime) or when its offer reaches this space (`access`).\n\n' +
      "Activate it with `POST /api/spaces/{id}/packages`, deactivate it with `DELETE /api/spaces/{id}/packages/{scope}/{name}`.",
  },
  shared_by: {
    type: ["object", "null"],
    description:
      'Who placed it here — on `via: "shared"` placements only. `null` there when the row was left by a home move rather than placed by a person, once that account is gone, or once they have left this organization. Always `null` for `home` and `system`.',
    required: ["user_id", "name"],
    properties: {
      user_id: { type: "string" },
      name: { type: "string" },
    },
  },
} as const;

/**
 * The `home_space_id` / `home_writable` / `home_deletable` / `home_shareable`
 * group, on every shape that carries a package's home (`AgentDetail`,
 * `OrgPackageItem`, `OrgPackageItemDetail`, `PackageHome`); `AgentListItem`
 * carries `home_space_id` alone, and `LibraryPackageList` the group without
 * `home_shareable`, which its `allowed_actions` (`choose_spaces`) already says. ONE
 * definition: the server computes all four in one place (`homeWireForCaller`),
 * and four hand-copied descriptions drifted the moment the contract changed.
 */
const PACKAGE_HOME_PROPERTIES = {
  home_space_id: {
    type: ["string", "null"],
    description:
      "Space (`spc_…`) whose `<type>:write` authorizes editing, publishing, renaming and deleting this package — emitted ONLY when the caller reaches that space. `null` means the home is not a space this caller can see: a colleague's personal space, for instance, which is readable through a placement but never nameable, or a system package, which the platform ships into every space instead of housing in one. Use `home_writable` rather than inferring authority from this field. Other spaces the package is placed in consume it and never gain write authority.",
  },
  home_writable: {
    type: "boolean",
    description:
      "Whether THIS caller holds the package type's `write` in its home space — the exact predicate the write routes enforce (`PUT`, publish, restore, rename, move). `false` on a package the caller may read but not author, including one whose `home_space_id` is withheld. It does NOT answer for `DELETE`, which enforces `<type>:delete`: read `home_deletable` for that.",
  },
  home_deletable: {
    type: "boolean",
    description:
      "Whether THIS caller holds the package type's `delete` in its home space — the exact predicate `DELETE` enforces, independent of `home_writable`. A member capped to `operator` may delete packages from their personal space even when they cannot edit them. `false` on a system package, which no principal may delete.",
  },
  home_shareable: {
    type: "boolean",
    description:
      "Whether THIS caller holds the package type's `share` in its home space — the exact predicate every act that widens the audience enforces: the share and the audience listing (`/shares`), plus the activation that has to create the placement first (`POST /api/spaces/{id}/packages` on a package this space does not yet hold). A withdrawal (`DELETE …/shares/{spaceId}`) accepts it too, or the target space's `deactivate` grant. Activating an ALREADY-placed package asks for no `share`. `share` decides who runs the package with whose credentials, so it is granted by the `admin` and `builder` presets and carried by no API key; a custom role may hold it without `write`, or `write` without it.",
  },
} as const;

const { home_shareable: _homeShareable, ...LIBRARY_HOME_PROPERTIES } = PACKAGE_HOME_PROPERTIES;

const readablePackageSpaceIds = {
  type: "array",
  items: { type: "string", pattern: SPACE_ID_RE.source },
  description:
    "The reached spaces where the package is placed and the caller sees it (the type's `read`; for an agent, `agents:run` too), inactive placements included. The detail answers from any request space to a caller who sees the package in one of them.",
} as const;

/**
 * What a write does to an `emoji:` icon (`normalizeEmoji`, `@appstrate/core/appearance`),
 * stated once for the identity component and every write body.
 */
export const EMOJI_ICON_WRITE_RULE =
  "An `emoji:` value written to an organization or a space must hold exactly one emoji of Unicode's RGI set, and is stored in its RGI form, the only rewrite being U+FE0F added or removed: a U+FE0F the emoji does not take is removed (`emoji:👍️` → `emoji:👍`), and one is added after each text-default pictograph or keycap base that lacks it (`emoji:❤` → `emoji:❤️`, `emoji:1⃣` → `emoji:1️⃣`, `emoji:👁‍🗨` → `emoji:👁️‍🗨️`).";

/** `credential_proxy_open` on the space object and on `PATCH /api/spaces/{id}`. */
export const CREDENTIAL_PROXY_OPEN_DESCRIPTION =
  "Whether members may use the space's connections directly, outside a run: " +
  "`/api/credential-proxy/connections`, `/api/credential-proxy/tools`, " +
  "`/api/credential-proxy/tools/call`, `/api/credential-proxy/proxy` without `X-Run-Id`, " +
  "`POST /api/integrations/{packageId}/discover` for an integration declaring auths, and the MCP " +
  "tools' integration tools (`search` and `describe` of the `integration_tool` kind, " +
  "`call_integration_tool`). `false` answers those routes " +
  "`403 credential_proxy_closed` and withholds those tools, for every role, organization owners " +
  "and admins included. Runs keep their connections: a run the platform executes reaches them " +
  "from its own loop, a remote run (`X-Run-Id`) its bound ones. Closing it does not stop a " +
  "member who may launch an inline run from having an agent make the call inside that run; " +
  "that is governed by the inline-run permission of the member's role. Default `true`.";

/** A model-call failure as a run and its failure notice carry it (`RunModelError`). */
export const MODEL_ERROR_SCHEMA = {
  oneOf: [
    {
      type: "object",
      required: ["category", "retryable", "status", "message"],
      properties: {
        category: { type: "string", enum: [...MODEL_ERROR_CATEGORIES] },
        reason: extensibleEnum(MODEL_ERROR_REASONS, {
          description:
            "Known cause of the failure, finer than its category. `quota_exhausted`: the quota of the " +
            "model connection is used up; a new run uses the next connection of the configuration, " +
            "if there is one.",
        }),
        retryable: { type: "boolean" },
        status: { type: ["integer", "null"], minimum: 100, maximum: 599 },
        message: { type: ["string", "null"] },
      },
    },
    { type: "null" },
  ],
};

/**
 * The visual identity of an agent, a space or an organization — one `icon`
 * and one `color`, both always present, both nullable. The one definition every
 * resource carrying an identity spreads.
 */
export const APPEARANCE_PROPERTIES = {
  icon: {
    type: ["string", "null"],
    description: `The icon, \`null\` when none is set. Written as \`lucide:<name>\` (a Lucide icon, e.g. \`lucide:bot\`), \`emoji:<one emoji>\`, or — on an organization only — an uploaded image as a base64 data URI, ${ICON_IMAGE_TYPES.map((type) => `\`data:${type};base64,…\``).join(" or ")} (at most ${ICON_IMAGE_MAX_BYTES} bytes and ${ICON_IMAGE_MAX_SIZE}×${ICON_IMAGE_MAX_SIZE} px). ${EMOJI_ICON_WRITE_RULE}\n\nAn agent's is its manifest \`icon\`, read as written: it may also be another Iconify id (\`<prefix>:<name>\`) or an image URL, and a client draws nothing for a value it cannot parse.`,
  },
  color: {
    type: ["string", "null"],
    description: `The colour, a palette key: ${APPEARANCE_COLORS.map((c) => `\`${c}\``).join(", ")}. \`null\` means derived from the resource id (a stable hue, never \`neutral\` nor \`transparent\`); \`neutral\` and \`transparent\` (no tile colour: the icon drawn on the surface under it) are explicit choices. An agent's is \`_meta["dev.appstrate/ui"].color\`, \`null\` when that is not a palette key.`,
  },
} as const;

/** The field a person's message goes to, on the surfaces that describe the agent itself. */
const AGENT_MESSAGE_FIELD = {
  type: ["string", "null"],
  description:
    'The input field that holds what a person says to the agent, of any type. An agent that names one is made to be talked to: the screens present it so, and the chat and the Responses API put there what the person says. Read from its saved manifest, `_meta["dev.appstrate/interaction"].message_field`; null when the manifest names none. A launch takes the field of the version it runs, which may name another: `input.message_field` of the agent read at that version.',
};

/** The message an agent's manifest declares, on every surface that describes the agent. */
export const AGENT_MESSAGE = {
  type: ["object", "null"],
  required: ["required", "attachments"],
  properties: {
    required: {
      type: "boolean",
      description: "Whether a launch without a message is refused.",
    },
    attachments: {
      type: "boolean",
      description: "Whether the message may carry files, with or without a text.",
    },
  },
  description:
    'The message this agent takes: what someone says to it for one run, beside its parameters (`input`). `null` when it takes none. Its manifest declares it in `_meta["dev.appstrate/interaction"].message`.',
};

export const ORG_SETTINGS_PROPERTIES = {
  restrict_package_copy: {
    type: "boolean",
    description:
      "When true, copying a package OUT of the space that owns it requires the source package type's `share` in its home space: `POST /api/packages/{scope}/{name}/fork`, `GET /api/packages/{scope}/{name}/{version}/download` and `GET /api/agents/{scope}/{name}/bundle` answer `403 package_copy_restricted` otherwise. Default false — reading implies copying, as in Notion, Drive and Figma. SKILLS are exempt on all three: the CLI's `code sync` downloads them into a local checkout by design. A SERVER-side agent run is unaffected — it assembles the same bundle and hands it to nobody — but `appstrate run --local`, which downloads one, is not: a copy of the agent leaves the platform to perform it, which is what this setting is about.",
  },
  api_version: {
    type: "string",
    description:
      "Pinned API version for this organization (format: YYYY-MM-DD). Automatically set to the current version at org creation. New API versions do not affect existing orgs until explicitly updated. On write, a version the server cannot serve is rejected with `400 unsupported_api_version` — an unserveable pin would make every org-scoped route fail for this organization.",
  },
  dashboard_sso_enabled: {
    type: "boolean",
    description:
      "When true, org-level (dashboard) OAuth clients can be created and the SSO tab is exposed in the org settings UI. Defaults to false — most orgs only need space-level SSO for their end-users.",
  },
  personal_space_role: {
    oneOf: SPACE_ROLE_REFERENCE_ONE_OF,
    description:
      'The default role of members and guests in their own personal space: `{ preset_role }` (`admin`, `builder`, `operator`, `runner`, `viewer`) or `{ custom_role_id }` (a `srl_` id of this organization). Defaults to `{ preset_role: "admin" }`. Always present on read, optional on `PATCH`. A change applies from the next request.\n\n' +
      "- **Owners and admins** always hold `admin` in their own personal space.\n" +
      "- **A member** holds the chosen role. Below `admin`, they also hold `agents:delete`, `skills:delete`, `integrations:delete` and `schedules:delete`, to remove what they already have.\n" +
      "- **A guest** holds what the chosen role and `operator` both grant, plus the same four permissions: `admin` or `builder` gives a guest `operator`, `viewer` or `runner` applies as it is.\n" +
      "- **An override** for one person (`PUT /api/orgs/{orgId}/members/{userId}/personal-space-role`) wins over this default.\n\n" +
      "**Without `agents:write`** (`operator`, `runner`, `viewer`), a member cannot create, edit or run inline (`403 inline_run_not_allowed_in_space`). A launch runs the published version (`404 no_published_version` without one), and an explicit draft needs write access in the package's home space (`403 draft_not_writable`). Existing schedules keep the draft they were allowed to select.\n\n" +
      "**Custom roles.** An id that is not a role of this organization is `404 not_found`. A role named here cannot be deleted (`409 role_in_use` with `org_default: true`).",
  },
};

/** Generation settings stored for an agent at one level; `null`: none. */
export const NULLABLE_GENERATION = {
  oneOf: [{ $ref: "#/components/schemas/ModelGenerationSettings" }, { type: "null" }],
} as const;

/** Where a setting in force comes from: the space's own level, the organization's, or neither (`default`). */
const IN_FORCE_SOURCE = {
  type: "string",
  enum: ["space", "organization", "default"],
} as const;

/**
 * `in_force` of a space's settings: the value a run in the space
 * starts from (`resolvePackageSettings`, the rule a run applies) and the level it comes from.
 */
export const inForce = (value: object, description: string) =>
  ({
    type: "object",
    required: ["value", "source"],
    description,
    properties: { value, source: IN_FORCE_SOURCE },
  }) as const;

/** A run another run's row names (`RelatedRun`): `origin_run` and `previous_run`. */
const RELATED_RUN_SHAPE = {
  required: [
    "id",
    "runNumber",
    "status",
    "spaceId",
    "packageId",
    "agent_name",
    "package_ephemeral",
  ],
  properties: {
    id: { type: "string" },
    runNumber: { type: ["integer", "null"] },
    status: {
      type: "string",
      enum: [...runStatusValues],
      description: "As it is now, not as it was at launch.",
    },
    spaceId: { type: "string" },
    packageId: {
      type: ["string", "null"],
      description: "Its agent. Null when that agent has been deleted.",
    },
    agent_name: {
      type: ["string", "null"],
      description: "Its agent's name, copied at launch.",
    },
    package_ephemeral: { type: "boolean", description: "True for an inline run." },
  },
} as const;

/** What a set of runs adds up to (`SubRunsSummary`): `sub_runs` and `GET /api/orgs/{orgId}/runs/summary`. */
export const RUN_SUMS_PROPERTIES = {
  total: { type: "integer", minimum: 0, description: "How many runs." },
  active: { type: "integer", minimum: 0, description: "Those not terminal yet." },
  failed: {
    type: "integer",
    minimum: 0,
    description: "Those that ended `failed` or `timeout`.",
  },
  cost: {
    type: ["number", "null"],
    description:
      "The sum of their costs in USD. Null when none has a cost; a run's cost is written when it ends.",
  },
  cost_pricing_status: {
    type: ["string", "null"],
    enum: ["priced", "partial", "unpriced", null],
    description:
      "The worst `cost_pricing_status` among them: `unpriced`, else `partial`, else `priced`. Null when none carries one.",
  },
  tool_call_count: {
    type: ["integer", "null"],
    minimum: 0,
    description:
      "The sum of their `tool_call_count`. Null as soon as one of them has none recorded.",
  },
} as const;
export const RUN_SUMS_REQUIRED = Object.keys(RUN_SUMS_PROPERTIES);

/** A run size stored at one level; `null`: none. */
export const NULLABLE_RUN_SIZE = { type: ["string", "null"], enum: [...RUN_SIZES, null] } as const;

/**
 * The two members of the per-space input layer, shared by the
 * `AgentInputSettings` component (below), by `AgentDetail.input`, and by the
 * CLOSED write body of `PUT /api/agents/{scope}/{name}/input-settings`
 * (`openapi/paths/agents.ts`).
 *
 * The write body cannot simply `$ref` the component and add
 * `additionalProperties: false`: that keyword does not compose through
 * `allOf`/`$ref` — it only sees the `properties` declared in the SAME schema
 * object. And the component itself cannot be closed, because `AgentDetail.input`
 * composes it with `schema` / `file_constraints` / `ui_hints`; closing the base
 * would make that conjunction unsatisfiable. Sharing the properties is the one
 * form that keeps `locked_fields` documented once.
 */
export const AGENT_INPUT_SETTINGS_PROPERTIES = {
  values: {
    type: "object",
    description:
      "Values stored for this space. Validated against the manifest `input.schema` with `required` dropped: leaving a required field empty here means it is asked at launch.",
    additionalProperties: true,
  },
  locked_fields: {
    type: "array",
    items: { type: "string", minLength: 1 },
    description:
      "Input fields no caller may set at launch. A run or schedule that sets one is refused with 400 `locked_input_field`. A required field may not be locked unless it has a value (author `default` or an entry in `values`) — otherwise the write is refused with 400 `locked_required_field_empty`.",
  },
};

/** What every `start_run` result carries, whether the run ended or the wait did. */
const START_RUN_REQUIRED = ["id", "packageId", "status", "done", "warnings"];
const START_RUN_COMMON_PROPERTIES = {
  id: { type: ["string", "null"], description: "The run id." },
  packageId: { type: ["string", "null"], description: "The run's agent (`@scope/name`)." },
  status: { type: ["string", "null"], enum: [...runStatusValues, null] },
  warnings: {
    type: "array",
    description: "The launch's `warnings` (see LaunchWarnings); `[]` when none.",
    items: { $ref: "#/components/schemas/ConnectionResolutionWarning" },
  },
  space: {
    type: "object",
    description:
      "The space the run was launched in. Present on an org-wide MCP connection only, where each call names its space.",
    required: ["id", "name"],
    additionalProperties: false,
    properties: { id: { type: "string" }, name: { type: "string" } },
  },
};

/**
 * `OrgPackageItem`, a const so `IntegrationIndexItem` extends it in the SAME
 * schema object: verify-openapi's shared-type check reads only the properties
 * declared there, never through `allOf`.
 */
/** An agent's `required` flag on one of its integrations (`AgentListItem`, connection readiness). */
const AGENT_INTEGRATION_REQUIRED =
  "The agent's `integrations_configuration.<id>.required`: whether a run refuses to start without it — the integration not active in the space, or no connection bound.";

/** `space_ids` of an index row (`AgentListItem`, `OrgPackageItem`). */
const INDEX_SPACE_IDS = {
  type: "array",
  minItems: 1,
  items: { type: "string", pattern: SPACE_ID_RE.source },
  description:
    "The spaces of the index where the package is ACTIVE (spc_ prefix): the request's space on a single-space index; on a list spanning spaces, those among the spaces it reads, the package's home first when it is one of them, then in the order of `GET /api/spaces`.",
};

/** `message_space_ids` of an agent (`AgentListItem`, `AgentDetail`). */
const MESSAGE_SPACE_IDS = {
  type: "array",
  items: { type: "string", pattern: SPACE_ID_RE.source },
  description:
    "The spaces of `space_ids`, in the same order, where the caller may open a conversation with the agent by writing it a first message (`POST /api/agents/{scope}/{name}/run` with `agent_conversation_id`). Judged on the definition a launch runs there: the draft for a caller who may write the agent, else its latest published version.\n\nA space is left out when the caller's role there does not allow launching agents, reading one's runs and using the chat, or when nobody could start the run from there without changing the agent or the space: no message field, a locked field, a skill it declares missing, a required integration not active. A missing connection, model or credit leaves the space in.\n\nPresent for a dashboard session only.",
};

/** An agent's required integrations not active in the space (`AgentListItem`, `GET /api/me/context`). */
export const INACTIVE_REQUIRED_INTEGRATIONS = {
  type: "array",
  items: { type: "string" },
  description:
    "Ids of the integrations the agent declares `required` that are not active in this space; `[]` when none. Non-empty: a launch here is refused (`409`, `errors[].code: integration_not_active`) until each is activated in this space (`POST /api/spaces/{id}/packages`). Empty does not mean the launch will succeed: connections are judged at launch and by `GET /api/agents/{scope}/{name}/connection-readiness`. Judged on the definition a launch with `version` omitted runs: the latest published version (the rest of the entry describes the draft), or, for an agent with no published version, the draft (`version=draft` is then its only launch), or a system agent's own definition. A launch naming another version may differ.",
};

const ORG_PACKAGE_ITEM_SCHEMA = {
  type: "object",
  // Always emitted by the listOrgItems mapper. `created_by_name` stays
  // optional (omitted when there's no creator); `scope` is not emitted by
  // the org-package list (shared-type marks it optional).
  required: [
    "id",
    "source",
    "createdAt",
    "updatedAt",
    "name",
    "description",
    "icon",
    "keywords",
    "created_by",
    "used_by_agents",
    "version",
    "auto_installed",
    "forked_from",
    "home_space_id",
    "home_writable",
    "home_deletable",
    "home_shareable",
    "space_ids",
  ],
  properties: {
    id: { type: "string" },
    space_ids: INDEX_SPACE_IDS,
    orgId: {
      type: ["string", "null"],
      description: "Owning organization ID (null for system packages)",
    },
    name: { type: "string" }, // getPackageDisplayName always returns a string (falls back to id)
    description: { type: ["string", "null"] },
    icon: {
      type: ["string", "null"],
      description:
        "The manifest's `icon`: an Iconify id (`<prefix>:<name>`, e.g. `logos:slack-icon`, `lucide:bot`) or an image URL, `null` when it declares none. Read off the same rendered manifest as `name` and `description`, so an index page can draw its cards from this listing alone.",
    },
    keywords: {
      type: "array",
      items: { type: "string" },
      description:
        "The manifest's `keywords`, `[]` when it declares none — what an index page's search matches on beyond the name and the description.",
    },
    source: { type: "string", enum: [...packageSourceValues] },
    created_by: { type: ["string", "null"] },
    created_by_name: { type: "string" },
    used_by_agents: { type: "integer" },
    version: { type: ["string", "null"], description: "Manifest version (semver)" },
    auto_installed: { type: "boolean" },
    forked_from: { type: ["string", "null"], description: "Source package ID if forked" },
    ...PACKAGE_HOME_PROPERTIES,
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
} as const;

/**
 * All OpenAPI schema definitions (components/schemas).
 */
export const schemas = {
  // Shared field-error item carrying the connection-resolution "smuggle"
  // fields surfaced by services/integration-connection-resolver.ts:
  // translateResolutionError (mirrors the `ResolutionFieldError` TS type in
  // @appstrate/core/api-errors). Extracted into one component so every
  // consumer (ProblemDetail.errors, and any future readiness DTO) shares one
  // shape and can't drift. The base four (`field`/`code`/`message`/`title`)
  // come from ValidationFieldError; the extras are each
  // populated only for the matching resolution `code`(s) and so are all optional.
  ResolutionFieldError: {
    type: "object",
    required: ["field", "code", "message"],
    properties: {
      field: { type: "string" },
      code: {
        type: "string",
        description: `On a connection-resolution item (\`field: integrations.<id>\`) one of ${CONNECTION_RESOLUTION_ERROR_CODES.map((c) => `\`${c}\``).join(", ")} — the extras below are keyed on it — or one of ${INTEGRATION_MANIFEST_FAILURE_CODES.map((c) => `\`${c}\``).join(", ")} (the declared integration's manifest could not be loaded; no extras), or, on \`POST /api/runs/remote\` only, \`remote_binds_one_connection\` (the cascade binds several connections to an integration, and a remote runner addresses one per integration; no extras). On a launch response's \`warnings[]\` item, one of ${[...CONNECTION_RESOLUTION_WARNING_CODES, ...RUN_LAUNCH_WARNING_CODES].map((c) => `\`${c}\``).join(", ")} (see ConnectionResolutionWarning and RunLaunchWarning). On a refused launch override key (\`field: connection_overrides.<id>\` or \`dependency_overrides.<id>\`), one of ${OVERRIDE_REFUSAL_CODES.map((c) => `\`${c}\``).join(", ")}. On any other validation item, the validator's own code.`,
      },
      message: { type: "string" },
      title: {
        type: "string",
        description: "Human-readable title; preserved from the underlying error factory.",
      },
      line: {
        type: "integer",
        minimum: 1,
        description:
          "On a file-level validation item, the 1-based line where the validator stopped, counted in the file itself (e.g. `skill_invalid_frontmatter` on a YAML syntax error: the opening `---` is line 1). Absent when unknown.",
      },
      column: {
        type: "integer",
        minimum: 1,
        description: "The 1-based column beside `line`.",
      },
      // Channel-specific smuggles surfaced by services/integration-connection-resolver.ts:translateResolutionError.
      // Documented here so SDK consumers can rely on them without reading the resolver source.
      candidate_connections: {
        type: "array",
        items: {
          type: "object",
          required: [
            "id",
            "label",
            "account_id",
            "owned_by_actor",
            "needs_reconnection",
            "scopes_granted",
            "missing_scopes",
            "extra_scopes",
            "refused_broader",
          ],
          properties: {
            id: { type: "string" },
            label: {
              type: "string",
              description:
                "User-given name. Always present — the column is NOT NULL, because a run binding several connections addresses each by its label.",
            },
            account_id: {
              type: "string",
              description: "The auth's account discriminator (`sub` claim, email, host…).",
            },
            owned_by_actor: {
              type: "boolean",
              description:
                "True when the connection is the caller's own, false when another member shared it in the space.",
            },
            needs_reconnection: {
              type: "boolean",
              description:
                "True when the connection's credentials died: it is listed so the choice is complete, but a run naming it fails with `needs_reconnection` until it is reconnected.",
            },
            scopes_granted: {
              type: "array",
              items: { type: "string" },
              description: "OAuth scopes the connection holds; empty off `oauth2`.",
            },
            missing_scopes: {
              type: "array",
              items: { type: "string" },
              description:
                "Scopes the agent's selected tools require that the connection lacks; empty when it covers them. A run naming a candidate with a non-empty list fails with `insufficient_scopes`. Always empty on the credential proxy, which selects no tool.",
            },
            extra_scopes: {
              type: "array",
              items: { type: "string" },
              description:
                "Catalog scopes the connection grants beyond the agent's selection, as readiness `candidates[].extra_scopes`; empty when none, when it also misses some, or when breadth is unjudged. Always empty on the credential proxy.",
            },
            refused_broader: {
              type: "boolean",
              description:
                "True when the integration refuses the connection for its `extra_scopes` (`refuse_broader_connections`): a run naming it fails with `excess_scopes`. Always false on the credential proxy, which never refuses one.",
            },
          },
        },
        description:
          "Set on `must_choose_connection`: every connection the caller can reach that serves the agent's selected tools, their own and shared ones, working or not, least privilege first (the order of `candidates` in the readiness report). Each carries the fields that tell them apart.\n\n" +
          "The caller owns several such connections, or owns none while other members share some: a shared connection is never bound without an explicit choice. Saving an enabled schedule also answers it for its actor's only connection (see the `409` of that operation).\n\n" +
          "To retry, send the chosen `id`s in `connection_overrides` for that integration. On the credential proxy, the candidates are the connections bound to the run named by `X-Run-Id`, unranked, or every own and shared connection outside a run; the retry names one in `X-Connection-Id`.",
      },
      connection_id: {
        type: "string",
        description:
          "Populated on `needs_reconnection`, `insufficient_scopes` and `excess_scopes` (the connection to take out of the binding). On `needs_reconnection` with a replacement `remedy`, it identifies the connection to replace. Otherwise its owner may forward it as the connect kickoff's `connection_id`, with no `scopes`, so the existing connection is reconnected in place (what it holds plus the auth's manifest `required_scopes`) rather than duplicated. On `insufficient_scopes`, forwarding it upgrades that connection, which widens every agent that uses it: only under `remedy: upgrade_or_new`. Populated on `auth_serves_no_selected_tool` too, naming the connection an explicit set (pin, org default, run or schedule override) binds whose auth exposes none of the agent's selected tools: the remedy is taking it out of the set, not a connect flow.",
      },
      missing_scopes: {
        type: "array",
        items: { type: "string" },
        description:
          "Populated on `insufficient_scopes`. OAuth scopes the agent's selected tools require that the connection lacks.",
      },
      extra_scopes: {
        type: "array",
        items: { type: "string" },
        description:
          "Populated on `excess_scopes`: the integration refuses broader connections (`refuse_broader_connections`). Scopes of its catalog the connection grants that the agent does not ask for, identity scopes aside.",
      },
      remedy: {
        type: "string",
        enum: [...INSUFFICIENT_SCOPES_REMEDIES],
        description:
          "Populated on `insufficient_scopes`, on `excess_scopes` (never `upgrade_or_new`, a re-consent only adding scopes) and on `needs_reconnection` for an unidentifiable account. The latter requires changing the binding. Shares, pins and schedules keep the original connection ID until explicitly changed. `new_connection` — start a connect kickoff without `connection_id`, with `scopes: required_scopes`, then bind the new connection (a pin, or `connection_overrides`). `upgrade_or_new` — the same, or, the connection being the caller's own, forward `connection_id` to upgrade it in place, which widens every agent that uses it. `rebind_by_admin` — an admin pin or an enforced org default binds the connection: an admin must switch that binding, and no connect flow clears it. `rebind_by_schedule_owner` — the schedule's `connection_overrides` bind it: the schedule's owner must switch them.",
      },
      owned_by_actor: {
        type: "boolean",
        description:
          "Populated on `insufficient_scopes`, `excess_scopes` and `needs_reconnection`. True when the connection belongs to the calling actor, who alone may reconnect or upgrade it; false for another member's shared row.",
      },
      required_scopes: {
        type: "array",
        items: { type: "string" },
        description:
          "Populated on `not_connected`, `auth_key_mismatch`, `insufficient_scopes` and `excess_scopes` (never on `needs_reconnection`, whose reconnect re-consents what the connection holds plus the auth's manifest `required_scopes`). OAuth scopes the run's selected tools require on `auth_key`, empty when they require none. Forward as `scopes`, the empty list included, when starting a new connection so the consent covers them and no more.",
      },
      auth_key: {
        type: "string",
        description: `Populated on the codes a connect flow can clear (${CONNECT_FLOW_CODES.map((c) => `\`${c}\``).join(", ")}). Auth key of the integration manifest the connect flow must target (\`/auths/{authKey}/connect/...\`).`,
      },
      required_auth_key: {
        type: "string",
        description:
          "Populated on `auth_key_mismatch`, `auth_key_serves_no_selected_tool` and `auth_key_on_unauthenticated_integration`. The agent dep's `auth_key` per AFPS §4.1. On `auth_key_serves_no_selected_tool` it names an auth that exposes none of the agent's selected tools: an agent configuration error no connection clears — the agent's `auth_key` or its tool selection must change. On `auth_key_on_unauthenticated_integration` it names an auth of an integration that declares none (AFPS §4.4): the agent's `auth_key` must be removed.",
      },
      available_auth_keys: {
        type: "array",
        items: { type: "string" },
        description:
          "Populated on `auth_key_mismatch`. Auth keys the actor's existing connections use; helps the UI route to the correct connect method.",
      },
      source: {
        type: "string",
        enum: [...CONNECTION_RESOLUTION_SOURCES],
        description:
          "The cascade layer the item is about: the one whose set failed (`pinned_connection_unavailable`, `override_connection_unavailable`, `override_outranked`, the selection's layer on `connection_set_too_large`, and a member failing its health check — `needs_reconnection`, `insufficient_scopes`, `excess_scopes`, `auth_serves_no_selected_tool`), or the one that chose `[]` (`required_integration_unbound`, `integration_unbound`). Absent when no layer bound anything.",
      },
      connect_url: {
        type: "string",
        format: "uri",
        description:
          "Ready-to-open hosted-connect link for this item. Populated only on a run-kickoff 409, launch `warnings[]`, a `/api/credential-proxy/tools/call` connection-selection 409 or a `refusal` of a `not_ready` entry of `GET /api/credential-proxy/tools` whose caller opted in (`X-Appstrate-Connect-Offers`), and only on the items an oauth2 connect flow can clear for the calling actor (`not_connected` or `auth_key_mismatch` naming an `auth_key`, or `needs_reconnection` on a connection the actor owns, which the link reconnects in place). Never on `insufficient_scopes` or `excess_scopes`. Single-use and short-lived — when present, open it instead of calling the connect kickoff, which would mint a second link.",
      },
      expiresAt: {
        type: "string",
        format: "date-time",
        description: "Absolute expiry of `connect_url` (RFC 3339).",
      },
      packageId: {
        type: "string",
        description: "Integration package id `connect_url` connects (`@scope/name`).",
      },
    },
  },
  ProblemDetail: {
    type: "object",
    description: "RFC 9457 Problem Details for HTTP APIs",
    required: ["type", "title", "status", "detail", "code", "request_id"],
    properties: {
      type: { type: "string", format: "uri", description: "URI reference to error documentation" },
      title: { type: "string", description: "Short summary of the error type" },
      status: { type: "integer", description: "HTTP status code" },
      detail: { type: "string", description: "Human-readable explanation of this occurrence" },
      instance: {
        type: "string",
        description: "URI reference identifying this specific occurrence",
      },
      code: { type: "string", description: "Machine-readable error code (snake_case)" },
      request_id: { type: "string", description: "Unique request identifier (req_ prefix)" },
      param: { type: "string", description: "Parameter that caused the error" },
      retry_after: {
        type: "integer",
        description: "Seconds before retry; mirrored in the `Retry-After` header",
      },
      login_refusal: {
        type: "string",
        enum: ["grant", "integration"],
        description:
          "For login_rejected, identifies an OAuth grant rejection or a refusal returned by the integration's login tool.",
      },
      integration_diagnostic: {
        type: "string",
        description: "The integration login tool's own diagnostic when it supplied one.",
      },
      errors: {
        type: "array",
        description: "Field-level validation errors",
        items: { $ref: "#/components/schemas/ResolutionFieldError" },
      },
    },
  },
  /** One `errors[]` item of a `409 missing_integration_connection`. */
  ConnectionResolutionItem: {
    allOf: [
      { $ref: "#/components/schemas/ResolutionFieldError" },
      {
        type: "object",
        properties: {
          code: extensibleEnum(MISSING_INTEGRATION_CONNECTION_CODES),
        },
      },
    ],
  },
  MissingIntegrationConnectionProblem: {
    description:
      "`missing_integration_connection`: one `errors[]` item per integration that blocks the launch (`field: integrations.<id>`).",
    allOf: [
      { $ref: "#/components/schemas/ProblemDetail" },
      {
        type: "object",
        required: ["errors"],
        properties: {
          code: { type: "string", enum: ["missing_integration_connection"] },
          errors: {
            type: "array",
            items: { $ref: "#/components/schemas/ConnectionResolutionItem" },
          },
          version_ref: {
            type: "string",
            description:
              "On every run launch refusal: the definition judged, in `Run.version_ref` terms — `draft` or a concrete semver. An omitted `version` launches the latest published version, while connection readiness reads the draft for a caller who can write the agent, so re-check readiness with `version=<version_ref>`. Absent on a schedule write, which is judged against its `version_override`.",
          },
          active_in_spaces: {
            $ref: "#/components/schemas/ActiveInSpaces",
            description:
              "On an agent-run, inline-run or remote-run launch whose `errors[]` holds an `integration_not_active` item: the caller's other spaces where the agent (an inline run has no placement) and every integration required by the definition this launch runs (the version it names, or its default published version) are active. Connections are judged at launch there. Absent on a schedule write and on readiness.",
          },
        },
      },
    ],
  },
  ActiveInSpaces: {
    type: "array",
    description:
      "Other spaces within this credential's reach where the caller holds the permissions required by the refused operation, in space-list order. The specific error describes any additional activation checks. Empty for a credential pinned to this space and for an end-user. Ask the user before acting in another space.",
    items: {
      type: "object",
      required: ["id", "name"],
      properties: {
        id: { type: "string", description: "Space id (`spc_…`)." },
        name: {
          type: "string",
          description: "Space name, as a space listing shows it (not unique).",
        },
      },
    },
  },
  AgentNotActiveInSpaceProblem: {
    description:
      "`agent_not_active_in_space`: the agent is placed in this space but switched OFF. Repair it by activating it here (`POST /api/spaces/{id}/packages` with `packageId`), or use it in one of `active_in_spaces` (non-empty only). For a run or a schedule, alternatives require an active placement for the agent and its required integrations at the requested version (the latest publication when omitted), including its integration pins. An unavailable version or an unauthorized draft yields no alternative. A schedule for an end-user stays in its space. A bundle export checks only agent activation.",
    allOf: [
      { $ref: "#/components/schemas/ProblemDetail" },
      {
        type: "object",
        required: ["active_in_spaces"],
        properties: {
          code: { type: "string", enum: ["agent_not_active_in_space"] },
          active_in_spaces: { $ref: "#/components/schemas/ActiveInSpaces" },
        },
      },
    ],
  },
  ConnectionPinnedProblem: {
    description:
      "`connection_pinned`: an admin pin or a default (enforced or soft) names the connection, so the refused change would take a member from a set it binds whole. Remove the connection from that pin or default first: `layer` and `level` say which one, `spaceId` and `agent_package_id` where.",
    allOf: [
      { $ref: "#/components/schemas/ProblemDetail" },
      {
        type: "object",
        required: ["layer", "level"],
        properties: {
          code: { type: "string", enum: ["connection_pinned"] },
          layer: {
            type: "string",
            enum: ["admin_pin", "org_default"],
            description:
              "`admin_pin`: an agent's admin pin; `org_default`: an integration's default (the wire name of a space's default, the organization's included). A pin is named before a default.",
          },
          level: {
            type: "string",
            enum: [...GOVERNANCE_LEVELS],
            description:
              "`space`: the space's own pin or default (`/api/integrations/{packageId}/pins`, `…/default`); `organization`: the organization's, inherited by every team space that sets none (`/api/org-integrations/{scope}/{name}/pins/{agentPackageId}`, `…/default`).",
          },
          spaceId: {
            type: "string",
            description:
              "At the `space` level, the space storing the pin or default; at the `organization` level, the team space where the refused change meets it. Absent when the check spans every space and the organization's names the connection.",
          },
          agent_package_id: {
            type: "string",
            description: "On `admin_pin`: the agent the pin is for.",
          },
        },
      },
    ],
  },
  InlineRunNotAllowedProblem: {
    description:
      "`inline_run_not_allowed_in_space`: the caller's role in this space does not allow composing an inline run (it needs `agents:write` and `agents:run` here). `active_in_spaces` lists the caller's other spaces, within the credential's reach, where they hold both. This permission check does not evaluate integration activation or connections.",
    allOf: [
      { $ref: "#/components/schemas/ProblemDetail" },
      {
        type: "object",
        required: ["active_in_spaces"],
        properties: {
          code: { type: "string", enum: ["inline_run_not_allowed_in_space"] },
          active_in_spaces: { $ref: "#/components/schemas/ActiveInSpaces" },
        },
      },
    ],
  },
  ConnectionResolutionWarning: {
    description:
      "A declared, non-required integration the run starts without (its agent is told), or one it serves without a credential.\n\nThese codes are also the 409 item of the same state on a `required` integration, with the same fields:\n\n- `not_connected`: `auth_key`, `required_scopes`, and a `connect_url` only on an agent-run or inline-run launch sending `X-Appstrate-Connect-Offers`;\n- `must_choose_connection`: only other members' shared connections serve (`candidate_connections`);\n- `auth_key_mismatch`: `required_auth_key`, `available_auth_keys`, and the `auth_key` to connect when the dependency's own auth serves the selection;\n- `integration_not_active`: switched off in the space;\n- `integration_transport_unsupported`: its manifest declares the SSE transport; only Streamable HTTP is supported.\n\nTwo codes are warnings only:\n\n- `integration_unbound`: the layer named by `source` chose `[]`;\n- `integration_served_without_connection`: the connection is optional (`_meta[\"dev.appstrate/connection\"].requirement` is `optional`) and none is in reach, so the run calls the server without a credential. It carries `auth_key`, `required_scopes` and, with the same header, a `connect_url`. A remote run answers `not_connected` instead.",
    allOf: [
      { $ref: "#/components/schemas/ResolutionFieldError" },
      {
        type: "object",
        properties: {
          code: extensibleEnum(CONNECTION_RESOLUTION_WARNING_CODES),
        },
      },
    ],
  },
  RunLaunchWarning: {
    description:
      "A launch warning about the run rather than an integration; the run starts. `skill_scripts_need_sandbox` on `field: skills.<id>`: a skill of the agent ships scripts and no declared integration gives the run a workspace to execute them in (declare `@appstrate/sandbox`), so they are unavailable to it. `skills_fill_context` on `field: skills`: the skills loaded in the system prompt take more than a quarter of the model's context window; `message` gives both figures (set `on_demand: true` in the manifest's `skills_configuration` for those needed only in some cases). `timeout_capped` on `field: timeout`: the agent's `timeout` is above this deployment's ceiling, so the run ends earlier than it asks; `message` gives both durations.",
    allOf: [
      { $ref: "#/components/schemas/ResolutionFieldError" },
      {
        type: "object",
        properties: {
          code: extensibleEnum(RUN_LAUNCH_WARNING_CODES),
        },
      },
    ],
  },
  // `allOf`-merged into every launch success body.
  LaunchWarnings: {
    type: "object",
    required: ["warnings"],
    properties: {
      warnings: {
        type: "array",
        description:
          "Declared, non-required integrations the run starts without, the skills whose scripts it cannot execute (`skill_scripts_need_sandbox`), skills that take a large share of the model's context window (`skills_fill_context`), a `timeout` above the deployment's ceiling (`timeout_capped`), and the integrations it serves without a credential (`integration_served_without_connection`, required or not; a run registered with `POST /api/runs/remote` serves none without a credential: it answers `not_connected`, a 409 when required). Always present. A `required` integration in any other of these states is a 409 instead.",
        items: {
          oneOf: [
            { $ref: "#/components/schemas/ConnectionResolutionWarning" },
            { $ref: "#/components/schemas/RunLaunchWarning" },
          ],
        },
      },
    },
  },
  // `allOf`-merged into the success bodies of the two doors that switch a package on in a space.
  ActivationWarnings: activationWarningsSchema,
  ActivationWarning: {
    description:
      "A declared integration of the agent that is not active in the space (`code: integration_not_active`) or, on an organization offer, not offered as widely as the agent (`code: integration_not_offered`), in the launch `warnings[]` vocabulary (`field: integrations.<id>`). `required: true` — a launch of the agent in this space is refused (`409`, `errors[].code: integration_not_active`) until the integration is activated there; `false` — runs start without it (the launch `warnings[]` item).",
    allOf: [
      { $ref: "#/components/schemas/ResolutionFieldError" },
      {
        type: "object",
        required: ["required"],
        properties: {
          code: extensibleEnum(["integration_not_active", "integration_not_offered"]),
          required: {
            type: "boolean",
            description: "Whether the agent declares the integration `required`.",
          },
        },
      },
    ],
  },
  // The `structuredContent` of the MCP `start_run` tool, and its declared `outputSchema`.
  StartRunResult: {
    type: "object",
    description: `The \`start_run\` MCP tool's result. \`done\` is its only discriminant: \`true\` once the run reached a terminal status, \`false\` when the wait ended first — the run is still going, and the payload carries no outcome. ${START_RUN_RESUME_INSTRUCTION}`,
    oneOf: [
      { $ref: "#/components/schemas/StartRunPending" },
      { $ref: "#/components/schemas/StartRunTerminal" },
    ],
  },
  StartRunPending: {
    type: "object",
    required: START_RUN_REQUIRED,
    properties: { ...START_RUN_COMMON_PROPERTIES, done: { type: "boolean", const: false } },
    additionalProperties: false,
  },
  StartRunTerminal: {
    type: "object",
    required: START_RUN_REQUIRED,
    properties: {
      ...START_RUN_COMMON_PROPERTIES,
      done: { type: "boolean", const: true },
      result: {
        description:
          "What the run gave: `{ output }`, the payload of its `output` call, or, when it made none, `{ message }`, the text of its last message. Absent when it gave neither, and when `truncated` replaces it.",
      },
      question: {
        type: "object",
        description: "What a run that ended `input_required` asks; absent on any other.",
        required: ["questions", "how_to_answer"],
        additionalProperties: false,
        properties: {
          questions: { type: "array", items: { $ref: "#/components/schemas/AskedQuestion" } },
          how_to_answer: {
            type: "string",
            description:
              "Told to the model: the `start_run` call that answers them, or that the run waits for the person when the caller may not.",
          },
        },
      },
      error: { type: "string", description: "The run's own failure; never a wait outcome." },
      files: {
        type: "array",
        description: "Files the run published; absent when it published none.",
        items: {
          type: "object",
          required: ["id", "uri", "name", "mime", "size"],
          additionalProperties: false,
          properties: {
            id: { type: "string" },
            uri: { type: "string", description: "`appfile://` URI." },
            name: { type: "string" },
            mime: { type: "string" },
            size: { type: "integer", minimum: 0 },
          },
        },
      },
      truncated: {
        type: "boolean",
        const: true,
        description: `\`result\` was over ${RUN_RESULT_INLINE_MAX_BYTES} bytes of JSON: \`result_head\` holds its prefix, \`getRun\` the whole of it.`,
      },
      result_size_bytes: { type: "integer", minimum: 0 },
      result_head: { type: "string" },
      message: { type: "string", description: "How to read a truncated result." },
    },
    additionalProperties: false,
  },
  QuestionAnswer: {
    type: "object",
    description: "The answer to one question; `{}` leaves that one without an answer.",
    properties: {
      choices: {
        type: "array",
        minItems: 1,
        items: { type: "string" },
        description:
          "The `label` of the choice taken, or of several when the question is `multiple`.",
      },
      text: {
        type: "string",
        minLength: 1,
        maxLength: ANSWER_TEXT_MAX_CHARS,
        description: "The answer in one's own words, beside a choice or instead of one.",
      },
    },
    additionalProperties: false,
  },
  AskedQuestion: {
    type: "object",
    required: ["question"],
    description: "One question a run asks, as its model wrote it.",
    properties: {
      question: { type: "string" },
      choices: {
        type: "array",
        description: "The answers offered; absent when the answer is to be written.",
        items: {
          type: "object",
          required: ["label"],
          properties: { label: { type: "string" }, help: { type: "string" } },
          additionalProperties: false,
        },
      },
      multiple: { type: "boolean", description: "Several choices may be taken together." },
    },
    additionalProperties: false,
  },
  ModelGenerationSettings: {
    type: "object",
    additionalProperties: false,
    description:
      "Optional model sampling and reasoning controls. Omitted properties inherit the next lower-precedence layer.",
    properties: {
      temperature: {
        type: ["number", "null"],
        minimum: 0,
        maximum: 1,
        description:
          "Provider sampling temperature; null or omission inherits the runtime default.",
      },
      reasoning_level: {
        type: ["string", "null"],
        enum: [...MODEL_REASONING_LEVELS, null],
        description:
          "Portable reasoning effort normalized across providers; null or omission inherits the next lower-precedence layer, and `medium` applies when no layer sets one. `off` sends what the model's `generation.reasoning.off` says: an explicit disable, or no reasoning parameter at all.",
      },
    },
  },
  ModelCostTier: {
    type: "object",
    required: ["inputTokensAbove", "input", "output", "cacheRead", "cacheWrite"],
    description:
      "A request-wide price tier (USD per 1M tokens). When a request's input — input + cache-read + cache-write tokens — exceeds `inputTokensAbove`, the highest such tier prices the whole request. Thresholds are unique within a card.",
    properties: {
      inputTokensAbove: { type: "integer", minimum: 1 },
      input: { type: "number" },
      output: { type: "number" },
      cacheRead: { type: "number" },
      cacheWrite: { type: "number" },
    },
  },
  TokenUsage: {
    type: "object",
    additionalProperties: false,
    description:
      "Cumulative token usage in the AFPS wire format. `input_tokens` is net of cache: a request's whole prompt is `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`.",
    properties: {
      ...TOKEN_USAGE_COUNTER_PROPERTIES,
      tiers: {
        type: "array",
        description:
          "Per price tier, the share of the counters priced at it, one band per `input_tokens_above` (thresholds are unique). Absent when no request reached a tier.",
        maxItems: MAX_TOKEN_USAGE_TIERS,
        items: { $ref: "#/components/schemas/TokenUsageTier" },
      },
    },
  },
  TokenUsageTier: {
    type: "object",
    additionalProperties: false,
    required: ["input_tokens_above"],
    description:
      "The tokens of the requests priced at the tier above `input_tokens_above` — a subset of the usage's counters, which count every request. The threshold is compared to a request's whole prompt (input + cache read + cache write) and matches a rate card tier's `inputTokensAbove`; the band's counters stay net of cache.",
    properties: {
      input_tokens_above: { type: "integer", minimum: 1 },
      ...TOKEN_USAGE_COUNTER_PROPERTIES,
    },
  },
  ModelGenerationCapabilities: {
    type: "object",
    additionalProperties: false,
    required: ["temperature", "reasoning"],
    description:
      "Normalized support facts derived from the model's record in Appstrate's pinned model registry, refined by stricter provider transport declarations. A model the registry has no record of (a gateway model) takes its reasoning levels from its declared `reasoning`: `off`, `low`, `medium` and `high` when it reasons, `off` alone otherwise. `unknown` keeps temperature forward-compatible, while reasoning levels are selectable only when explicitly supported; it remains distinct from an explicit upstream refusal.",
    properties: {
      temperature: { type: "string", enum: [...modelCapabilitySupportSchema.options] },
      reasoning: {
        type: "object",
        additionalProperties: false,
        required: ["supported", "adaptive", "levels"],
        properties: {
          supported: { type: "string", enum: [...modelCapabilitySupportSchema.options] },
          temperature_compatible: {
            type: "string",
            enum: [...modelCapabilitySupportSchema.options],
            description:
              "Optional compatibility fact for combining a custom temperature with active reasoning. Omission means unknown.",
          },
          adaptive: { type: ["boolean", "null"] },
          levels: {
            type: "object",
            additionalProperties: {
              type: "string",
              enum: [...modelCapabilitySupportSchema.options],
            },
            propertyNames: {
              enum: [...MODEL_REASONING_LEVELS],
            },
          },
          off: {
            type: "string",
            enum: [...MODEL_REASONING_OFF_BEHAVIOURS],
            description:
              "What level `off` puts on the wire. `disables`: an explicit reasoning-off parameter. `unsent`: no reasoning parameter, so the server keeps its own default and some models still reason. Absent when the model does not reason, does not take `off`, or when what it sends is not known. An alias never reports it: it would identify the backing model.",
          },
        },
      },
    },
  },
  User: {
    type: "object",
    // Better-Auth-owned shape: the platform documents the three fields it
    // relies on, but Better Auth also emits emailVerified/image/createdAt/
    // updatedAt (+ the platform `realm` column). The SPA reads the user via the
    // Better Auth client, not the generated OpenAPI type, so the full set is
    // framework-owned — declare the response open rather than mirror an
    // upstream shape that changes on Better Auth upgrades.
    additionalProperties: true,
    required: ["id", "name", "email"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      email: { type: "string" },
    },
  },
  SpacePackage: {
    type: "object",
    description:
      "A package PLACED in a space, with `enabled` and its model overrides. The row survives deactivation — every setting on it is kept — and goes away only when the placement behind it is withdrawn: the share is revoked (`DELETE /api/packages/{scope}/{name}/shares/{spaceId}`), or the package's home moves out of the space and leaves it (`keep_in_previous_home: false`, or a personal space); where an offer of the organization still reaches the space, the row stays as an offer row instead. It carries no version: outside its home space a package runs its latest published version, and its draft runs for whoever can write it.",
    // The spacePackageSelect projection emits every field unconditionally
    // (package_type/package_source come from the join). `object` is spec-only
    // (not on the SpacePackage shared type). Stored input values and their locks
    // are not here — they are read via `GET /api/agents/{scope}/{name}`
    // (`AgentDetail.input`), where the schema and the locks travel with them.
    //
    // CASING: this object deliberately mixes cases and the spec matches the
    // runtime serializer (`services/space-packages.ts:spacePackageSelect`)
    // field-for-field — spec==runtime is the hard invariant, so do NOT "normalize".
    //   - `packageId`/`modelId`/`updatedAt` are camelCase per the
    //     universal *Id / timestamp carve-out (docs/CASING_CONVENTIONS.md).
    //   - `installed_at` is snake_case: the projection aliases the COLUMN of
    //     that name, so it DIVERGES from the timestamp carve-out. Documented
    //     module carve-out, and the one place the activation vocabulary does
    //     not reach — the column is data, renamed by a migration or not at all.
    required: [
      "packageId",
      "generation",
      "modelId",
      "run_size",
      "enabled",
      "installed_at",
      "updatedAt",
      "package_type",
      "package_source",
      "draft_manifest",
    ],
    properties: {
      object: { type: "string", enum: ["space_package"] },
      packageId: { type: "string", description: "Package ID from org catalog" },
      generation: NULLABLE_GENERATION,
      modelId: { type: ["string", "null"], description: "Model override for this space" },
      run_size: {
        ...NULLABLE_RUN_SIZE,
        description:
          "Run size chosen for the agent in this space: the memory and CPU its runs get. `null` inherits the organization's size, else the default size.",
      },
      enabled: { type: "boolean" },
      installed_at: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
      package_type: { type: "string", enum: [...packageTypeValues] },
      package_source: { type: "string", enum: [...packageSourceValues] },
      draft_manifest: {
        type: ["object", "null"],
        description: "Raw draft manifest JSONB for the placed package.",
      },
    },
  },
  // READ shape — deliberately open, see ORG_SETTINGS_PROPERTIES above. The
  // write body of PATCH /api/orgs/{orgId}/settings is the closed twin.
  OrgSettings: {
    type: "object",
    description: "Organization settings (extensible)",
    required: ["personal_space_role"],
    properties: ORG_SETTINGS_PROPERTIES,
  },
  ProfileBatchItem: {
    type: "object",
    required: ["id"],
    properties: {
      id: { type: "string" },
      // Nullable: `profiles.display_name` has no NOT NULL constraint, so a
      // member who never set a display name serializes `null` here. Mirrors
      // the sibling `UserProfile.displayName`.
      displayName: { type: ["string", "null"] },
    },
  },
  UserProfile: {
    type: "object",
    description:
      "The dashboard user's profile — single serializer shared by GET and PATCH /api/profile.",
    required: ["id", "language", "email", "name", "can_create_org"],
    properties: {
      id: { type: "string" },
      displayName: { type: ["string", "null"] },
      language: { type: "string", enum: ["fr", "en"] },
      email: { type: "string", format: "email" },
      name: { type: "string" },
      can_create_org: {
        type: "boolean",
        description:
          "Whether `POST /api/orgs` would accept this user: true on an open instance, and for platform admins alone when organization creation is disabled (`AUTH_DISABLE_ORG_CREATION`).",
      },
    },
  },
  Organization: {
    type: "object",
    required: [
      "id",
      "name",
      "slug",
      "icon",
      "color",
      "role",
      "permissions",
      "createdAt",
      "deleting_at",
    ],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      slug: { type: "string" },
      ...APPEARANCE_PROPERTIES,
      role: { type: "string", enum: ORG_ROLES },
      permissions: {
        type: "array",
        items: { type: "string" },
        description:
          "The caller's ORG-LEVEL effective permissions in this organization: what the role grants, narrowed by the credential's ceiling (an API key's scopes, an OIDC scope claim). Space-level permissions are answered per space by GET /api/spaces.",
      },
      createdAt: { type: "string", format: "date-time", description: "Creation timestamp" },
      deleting_at: {
        type: ["string", "null"],
        format: "date-time",
        description:
          "When this organization's deletion was reserved, or null. Non-null on an organization that still exists means a DELETE was interrupted after the reservation; repeating the DELETE is the recovery.",
      },
    },
  },
  OrgMember: {
    type: "object",
    // `email`/`displayName` are best-effort joins (getOrgMembers emits
    // `?? undefined` when the user/profile row is missing) — NOT required.
    required: ["userId", "role", "joinedAt", "spaces"],
    properties: {
      userId: { type: "string" },
      displayName: { type: "string" },
      email: { type: "string" },
      role: { type: "string", enum: ORG_ROLES },
      joinedAt: { type: "string", format: "date-time" },
      spaces: {
        type: "array",
        description:
          "The spaces this member reaches, among those whose member list the caller may read (`GET /api/spaces/{id}/members`'s own rule, per space: `space-members:read` there for explicit members, plus `members:read` for implicit ones). A credential pinned to a space reads that space only. Ordered as `GET /api/spaces` lists them.",
        items: { $ref: "#/components/schemas/OrgMemberSpace" },
      },
      personal_space_role: {
        description:
          "The member's own role in their personal space, overriding the organization's `personal_space_role` (set with `PUT /api/orgs/{orgId}/members/{userId}/personal-space-role`). `null` means only \"no override\": the member follows the organization default (`personal_space_default_role`). An owner or admin cannot have one (`null`): they hold `admin` there. Omitted when the caller lacks `members:change-role`: only a caller who may change it reads it.",
        oneOf: [{ type: "null" }, ...SPACE_ROLE_REFERENCE_ONE_OF],
      },
      personal_space_default_role: {
        description:
          "The role this member would hold in their own personal space by the organization's `personal_space_role` default alone, without any override of their own and with the guest cap applied: `admin` for an owner or admin, `operator` for a guest under a default broader than `operator`. A role reference (`preset_role` or `custom_role_id`) plus its display `name`. Omitted when the caller lacks `members:change-role`, alongside `personal_space_role`. The platform's delete permissions held on top of the role are not part of it.",
        oneOf: SPACE_ROLE_NAMED_REFERENCE_ONE_OF,
      },
    },
  },
  OrgMemberSpace: {
    type: "object",
    required: ["id", "name", "source", "role"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      source: {
        type: "string",
        enum: ["explicit", "org_role", "open_space"],
        description:
          "How the member reaches the space: an explicit row, their org role (owner/admin), or the open space's default.",
      },
      role: {
        oneOf: [{ type: "null" }, ...SPACE_ROLE_NAMED_REFERENCE_ONE_OF],
      },
    },
  },
  SpaceAssignment: {
    type: "object",
    description:
      "A space membership the invitation applies when it is accepted. Exactly one of `preset_role` / `custom_role_id` is set.",
    required: ["spaceId"],
    oneOf: [{ required: ["preset_role"] }, { required: ["custom_role_id"] }],
    properties: {
      spaceId: { type: "string" },
      preset_role: { type: "string", enum: [...SPACE_ROLE_PRESETS] },
      custom_role_id: { type: "string", pattern: SPACE_ROLE_ID_PATTERN },
    },
    additionalProperties: false,
  },
  OrgInvitationInfo: {
    type: "object",
    required: [
      "id",
      "email",
      "role",
      "space_assignments",
      "token",
      "status",
      "expiresAt",
      "createdAt",
    ],
    properties: {
      id: { type: "string" },
      email: { type: "string" },
      role: { type: "string", enum: ORG_ROLES },
      space_assignments: {
        type: "array",
        items: { $ref: "#/components/schemas/SpaceAssignment" },
        description: "Space memberships applied when the invitation is accepted.",
      },
      token: { type: "string" },
      status: {
        type: "string",
        enum: ["pending", "declined"],
        description:
          "`declined`: the invitee turned it down (`POST /api/me/invitations/{id}/decline`). Listed until the date it would have expired, or until the same address is invited again; its token joins nothing, and it is not edited.",
      },
      expiresAt: { type: "string", format: "date-time" },
      createdAt: { type: "string", format: "date-time" },
    },
  },
  OrgDetail: {
    type: "object",
    required: ["id", "name", "slug", "icon", "color"],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      slug: { type: "string" },
      ...APPEARANCE_PROPERTIES,
      createdAt: { type: "string", format: "date-time" },
      deleting_at: {
        type: ["string", "null"],
        format: "date-time",
        description:
          "When this organization's deletion was reserved, or null. Non-null on an organization that still exists means a DELETE was interrupted after the reservation; repeating the DELETE is the recovery.",
      },
      storage: {
        type: "object",
        description:
          "Durable-file storage consumption for this organization. `used_bytes` is the running total of stored file bytes; `limit_bytes` is the raw per-org limit override (`files_bytes_limit`), or null when no override is set; `effective_limit_bytes` is the limit the write path enforces — the override, else the global quota (`ORG_STORAGE_QUOTA_BYTES`), else null (unlimited).",
        required: ["used_bytes", "limit_bytes", "effective_limit_bytes"],
        properties: {
          used_bytes: { type: "integer", description: "Bytes of durable files stored." },
          limit_bytes: {
            type: ["integer", "null"],
            description:
              "Per-org limit override in bytes, or null when no override is set (falls back to the global quota).",
          },
          effective_limit_bytes: {
            type: ["integer", "null"],
            description:
              "Effective limit in bytes the write path enforces (override ?? global quota), or null when unlimited.",
          },
        },
      },
      members: {
        type: "array",
        items: { $ref: "#/components/schemas/OrgMember" },
        description: "Empty unless the caller holds members:read.",
      },
      invitations: {
        type: "array",
        items: { $ref: "#/components/schemas/OrgInvitationInfo" },
        description:
          "Empty unless the caller holds members:invite, including any credential scope ceiling.",
      },
    },
  },
  AgentSkillRef: {
    type: "object",
    required: ["id", "home_writable"],
    properties: {
      id: { type: "string" },
      version: { type: "string" },
      name: { type: "string" },
      description: { type: "string" },
      home_writable: {
        type: "boolean",
        description:
          'Whether THIS caller holds the skill\'s `skills:write` in its home space — i.e. whether its DRAFT is theirs to run. A launch may opt one dependency into its working copy with `dependency_overrides: { "@scope/skill": "draft" }`, and the run routes answer `403 draft_not_writable` when this is false, so a client offers that option only where it is true. Always emitted.',
      },
    },
  },
  AgentListItem: {
    type: "object",
    // `running_runs`/`dependencies`/`scope`/`keywords`/`version` are always
    // emitted by the GET /api/agents mapper. `display_name`/`description`/
    // `schema_version`/`author` stay optional (manifest-derived, may be absent);
    // `forked_from` is not emitted by the list endpoint (shared-type optional).
    // There is no `active`: the listing IS the active set, so the field could
    // only ever say `true` — `AgentDetail.active` is where the switch is read.
    // `inactive_required_integrations` is emitted by the single-space index only:
    // an organization row spans spaces, each with its own activations.
    required: [
      "id",
      "icon",
      "color",
      "message_field",
      "message",
      "source",
      "type",
      "running_runs",
      "unread_count",
      "dependencies",
      "integrations",
      "scope",
      "keywords",
      "version",
      "published",
      "is_assistant",
      "space_ids",
      "home_space_id",
    ],
    properties: {
      id: { type: "string" },
      home_space_id: PACKAGE_HOME_PROPERTIES.home_space_id,
      space_ids: INDEX_SPACE_IDS,
      message_space_ids: MESSAGE_SPACE_IDS,
      ...APPEARANCE_PROPERTIES,
      message_field: AGENT_MESSAGE_FIELD,
      message: AGENT_MESSAGE,
      display_name: { type: "string" },
      description: { type: "string" },
      schema_version: { type: "string" },
      author: { type: "string" },
      keywords: { type: "array", items: { type: "string" } },
      source: { type: "string", enum: [...packageSourceValues] },
      scope: {
        type: ["string", "null"],
        description:
          "Scope from manifest name, including the leading `@` (e.g. `@myorg` from `@myorg/name`). Directly usable as the `{scope}` path parameter of package/agent operations.",
      },
      version: { type: ["string", "null"], description: "Version from manifest" },
      published: {
        type: "boolean",
        description:
          "True when the agent has a published version other than a prerelease (or is a system agent) — " +
          "run it via `runAgent` with `version` omitted. False means a draft or prereleases only: " +
          "omitting `version` answers 404 `no_published_version`.",
      },
      is_assistant: {
        type: "boolean",
        description:
          "The caller's own assistant: nobody else is listed one. The dashboard gives it a page of its own (My assistant) and leaves it out of its lists of agents; it is run and scheduled like any other.",
      },
      type: {
        type: "string",
        description: "Package type from manifest",
        enum: [...packageTypeValues],
      },
      inactive_required_integrations: {
        ...INACTIVE_REQUIRED_INTEGRATIONS,
        description:
          INACTIVE_REQUIRED_INTEGRATIONS.description +
          " Emitted by `GET /api/agents` only: absent from `GET /api/orgs/{orgId}/agents`, whose rows span spaces.",
      },
      integrations: {
        type: "array",
        description:
          "The integrations a launch with `version` omitted uses, required ones first, then by `name`. They come from the latest published version (a draft-only or system agent: its own), each at the version it pins, or its draft when no published version satisfies the pin.\n\nAs on a run, an integration declared optional that selects no tool or scope is left out. So is, on `GET /api/agents`, an optional one not active in the space. A required one not active stays and is also named in `inactive_required_integrations`.\n\n`name` and `icon` are the integration's own draft values. `dependencies.integrations` is the agent draft's declaration map.",
        items: {
          type: "object",
          required: ["id", "name", "icon", "required", "authenticated"],
          properties: {
            id: { type: "string", description: "Integration package id (`@scope/name`)." },
            name: {
              type: "string",
              description: "The manifest's `display_name`, the id when it declares none.",
            },
            icon: {
              type: ["string", "null"],
              description:
                "The manifest's `icon`: an Iconify id (`<prefix>:<name>`) or an image URL, `null` when it declares none.",
            },
            required: { type: "boolean", description: AGENT_INTEGRATION_REQUIRED },
            authenticated: {
              type: "boolean",
              description:
                "Whether the integration declares `auths`, as on the integration index. `false` for an unauthenticated integration (AFPS §7.2): it injects no credential and binds no connection.",
            },
          },
        },
      },
      running_runs: { type: "integer" },
      unread_count: {
        type: "integer",
        description:
          "Runs of this agent the CALLER has not read yet. Scoped to the requesting actor, like `EnrichedRun.unread` and a schedule's `unread_count`.",
      },
      dependencies: {
        type: "object",
        // `integrations` — which SaaS the agent talks to — is emitted to every
        // caller; a launcher is the one who connects them. `skills` is the
        // composition, withheld from a summary read
        // (`agents:run` without `agents:read`) and absent rather than empty.
        required: ["integrations"],
        properties: {
          skills: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "Withheld from a summary read (`agents:run` without `agents:read`).",
          },
          integrations: { type: "object", additionalProperties: { type: "string" } },
        },
      },
    },
  },
  // Composition base (AgentDetail.input, the run-config response) AND the
  // response body of PUT /agents/{scope}/{name}/input-settings. Left OPEN on
  // purpose — see AGENT_INPUT_SETTINGS_PROPERTIES above; that route's REQUEST
  // body is the closed twin, spelled in openapi/paths/agents.ts.
  AgentInputSettings: {
    type: "object",
    required: ["values", "locked_fields"],
    description:
      "The agent's stored input settings for one space: the values the editor set once (layer 2 of the input resolution) and the fields it froze. Both are full replacements — an omitted key means cleared, never unchanged.",
    properties: AGENT_INPUT_SETTINGS_PROPERTIES,
  },
  AgentDetail: {
    type: "object",
    // Always emitted by buildAgentDetailDto. `display_name`/`description`/
    // `updatedAt` stay optional: system agents omit `updatedAt`,
    // and the manifest-derived display_name/description may be absent (the
    // shared-type marks them optional to match). `forked_from` is optional for
    // a second reason: a summary read (`agents:run` without `agents:read`)
    // withholds the authoring history along with the manifest and the prompt.
    // The home group (`home_space_id`/`home_writable`/`home_deletable`/
    // `home_shareable`) is NOT part of that withheld set: a summary read still
    // has to know it may not edit, and an absent boolean would read as "not
    // answered yet" rather than "no".
    required: [
      "id",
      "icon",
      "color",
      "message_field",
      "source",
      "scope",
      "version",
      "definition",
      "dependencies",
      "message",
      "input",
      "running_runs",
      "last_run",
      "effective_timeout_seconds",
      "active",
      "space_ids",
      "read_space_ids",
      "home_space_id",
      "home_writable",
      "home_deletable",
      "home_shareable",
    ],
    properties: {
      id: { type: "string" },
      ...APPEARANCE_PROPERTIES,
      message_field: AGENT_MESSAGE_FIELD,
      display_name: {
        type: "string",
        description:
          "The agent's name: its DRAFT manifest's `display_name`, like its `icon` and `color` — the identity the index shows, for every reader, whichever `definition` the rest of the response is projected from.",
      },
      description: { type: "string" },
      source: { type: "string", enum: [...packageSourceValues] },
      scope: {
        type: ["string", "null"],
        description:
          "Scope from manifest name, including the leading `@` (e.g. `@myorg`). Directly usable as the `{scope}` path parameter of package/agent operations.",
      },
      version: { type: ["string", "null"], description: "Version from manifest" },
      definition: {
        type: "string",
        enum: ["draft", "published"],
        description:
          "The definition that the fields read from the manifest come from: `draft` is the working copy, `published` a published version, the `latest` one or the one `version` names.\n\n" +
          'Without `version`, a caller who may write the agent receives its draft, and everybody else its latest published version. When nothing is published, everybody receives the draft: `definition: "draft"` with `home_writable: false` means that the agent was never published. A launch that names no version then answers `404 no_published_version`.',
      },
      manifest: {
        type: "object",
        additionalProperties: true,
        description: "Full manifest object (user agents only)",
      },
      prompt: { type: "string", description: "Agent prompt markdown (user agents only)" },
      updatedAt: {
        type: "string",
        format: "date-time",
        description: "Last updated timestamp (user agents only)",
      },
      message: AGENT_MESSAGE,
      input: {
        // Stated explicitly alongside `allOf`: the branches below are a
        // conjunction on an object, and a reader that stops at the top level
        // (openapi-typescript, the breaking-change detector) must still see it.
        type: "object",
        // `values` + `locked_fields` are NOT re-spelled here: they are the
        // AgentInputSettings component, which is also the request and response
        // body of PUT /agents/{scope}/{name}/input-settings. Spelling them
        // twice is how `locked_fields` ended up documented as the full rule in
        // one place and a single clause in the other.
        allOf: [
          { $ref: "#/components/schemas/AgentInputSettings" },
          {
            type: "object",
            // The detail serializer always emits `schema` (falls back to an
            // empty object schema when the manifest declares no input wrapper),
            // on top of the two per-space layers the launch form needs.
            required: ["schema", "organization", "in_force"],
            properties: {
              schema: { type: "object", description: "Pure JSON Schema 2020-12 object" },
              message_field: {
                type: "string",
                description:
                  "The field of `schema` that holds what a person says to the agent, named by the same definition. Absent when it names none. The `message_field` of the agent itself is the draft's.",
              },
              in_force: {
                type: "object",
                required: ["values", "sources"],
                description:
                  "The values a launch starts from: per field the space's value, else the organization's (`values` merged with `organization.values`), and the level each field comes from. A summary read omits the fields the space locked from `values`, as it does above.",
                properties: {
                  values: { type: "object", additionalProperties: true },
                  sources: {
                    type: "object",
                    additionalProperties: { type: "string", enum: ["space", "organization"] },
                  },
                },
              },
              organization: {
                type: "object",
                required: ["values"],
                description:
                  "The organization's level of this agent's settings, which the space inherits field by field (`PATCH /api/org-packages/{scope}/{name}/settings`).",
                properties: {
                  values: {
                    type: "object",
                    additionalProperties: true,
                    description:
                      "Values the organization stores; a field absent from `values` above runs with this one. A summary read omits the fields the space locked, as it does from `values`.",
                  },
                },
              },
              file_constraints: { $ref: "#/components/schemas/FileConstraintsMap" },
              ui_hints: { $ref: "#/components/schemas/UIHintsMap" },
              property_order: {
                type: "array",
                items: { type: "string" },
                description: "Presentation order for schema properties",
              },
            },
          },
        ],
        description:
          "AFPS schema wrapper for the agent's parameters, plus the per-space stored values and field locks. Resolution order at launch: author default (JSON Schema `default`) < stored value (`values`, else `organization.values`, per field) < schedule value < caller input. A field named in `locked_fields` is not asked at launch and a caller that sets it is refused with 400 `locked_input_field`. A summary read (`agents:run` without `agents:read`) still receives every locked field's NAME, but `values` carries no entry for one — a field the launcher cannot set is not one it reads the stored value of. Read from a space where the agent is not placed (`availability: null`), `values`, `organization.values` and `in_force` are empty and `locked_fields` is `[]`.",
      },
      output: {
        type: "object",
        description: "AFPS schema wrapper for per-run output.",
        properties: {
          schema: { type: "object", description: "Pure JSON Schema 2020-12 object" },
          property_order: {
            type: "array",
            items: { type: "string" },
            description: "Presentation order for schema properties",
          },
        },
      },
      dependencies: {
        type: "object",
        // `integrations` (via parseManifestIntegrations) is emitted to every
        // caller — a launcher is the one who connects them. `skills`, the
        // composition, is withheld from a summary read
        // (`agents:run` without `agents:read`) and absent rather than empty.
        required: ["integrations"],
        properties: {
          skills: {
            type: "array",
            items: { $ref: "#/components/schemas/AgentSkillRef" },
            description: "Withheld from a summary read (`agents:run` without `agents:read`).",
          },
          integrations: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "version"],
              properties: {
                id: { type: "string" },
                version: { type: "string" },
                tools: {
                  oneOf: [
                    { type: "array", items: { type: "string" } },
                    { type: "string", enum: ["*"] },
                  ],
                  description:
                    "The tools the agent selects (optional). Either an array of selected tool names or the AFPS §4.4 wildcard literal '*' opting the agent into every upstream tool (requires integration's `allow_undeclared_tools: true`).",
                },
                scopes: {
                  type: "array",
                  items: { type: "string" },
                  description:
                    "Scopes the agent asks for by name, beside those of its tools (optional).",
                },
                auth_key: {
                  type: "string",
                  description:
                    "AFPS §4.4 — which of the integration's `auths` the agent uses (optional; absent lets any serving auth bind).",
                },
                required: {
                  type: "boolean",
                  description:
                    "AFPS §4.4 — `true`: a run refuses to start unless a connection binds. Absent or `false`: the run starts without it, reported in the launch response's `warnings`.",
                },
                api_access: {
                  type: "object",
                  description:
                    "The agent's limit on `api_call` (`_meta[\"dev.appstrate/api\"]`): a run's calls outside it answer `403 api_access_refused`. Absent: no limit. An empty array allows nothing (a stored limit that cannot be read).",
                  properties: API_ACCESS_PROPERTIES,
                },
              },
            },
          },
        },
      },
      last_run: {
        type: ["object", "null"],
        description: "Summary of the most recent run (null if never run)",
        // When present, the serializer always sets all of them (duration is nullable).
        required: ["id", "status", "answered", "started_at", "duration"],
        properties: {
          id: { type: "string" },
          status: { type: "string" },
          answered: { type: "boolean", description: "`answered` of that run." },
          started_at: { type: "string", format: "date-time" },
          duration: { type: ["integer", "null"] },
        },
      },
      running_runs: { type: "integer" },
      version_count: {
        type: "integer",
        description: "Number of published versions (0 for built-in agents)",
      },
      forked_from: { type: ["string", "null"], description: "Source package ID if forked" },
      ...PACKAGE_HOME_PROPERTIES,
      has_unarchived_changes: {
        type: "boolean",
        description:
          "Whether the draft has changes not yet published: it was saved after the latest version, or there is no version. `false` for a system agent.",
      },
      effective_timeout_seconds: {
        type: "integer",
        description:
          "Run timeout that will actually be enforced, in seconds: the manifest's `timeout` (or the platform default when it declares none) clamped to this deployment's `PLATFORM_RUN_LIMITS.timeout_ceiling_seconds`. Compare with `manifest.timeout` to detect a capped declaration. Emitted for system agents too, which do not expose `manifest`.",
      },
      active: {
        type: "boolean",
        description:
          "Whether the agent is ACTIVE in the space this detail was read from — the placement row's `enabled` where the package is placed here, the deployment's default where the space holds no row, `false` where it is not placed. Answered by the detail itself so a loaded page needs no second call. READING an agent never requires it to be active, which is why this endpoint answers 200 on `active: false` while `POST …/run`, `POST …/schedules` and `GET …/bundle` answer `404 agent_not_active_in_space`. The agents INDEX carries no such field — it lists the active set — so a page that must render an inactive agent reaches it from the space library. Always emitted.",
      },
      availability: {
        oneOf: [{ $ref: "#/components/schemas/PackageAvailability" }, { type: "null" }],
        description:
          "The library's projection for the space this detail was read from (`PackageAvailability`): why the agent is placed here, whether the space runs it, and whether this caller may offer it to the organization; null when the package is not placed in the space the detail was read from. Emitted by `GET` alone, and omitted where the agent is placed but the caller lacks `agents:read` in that space; the resource a write echoes omits it.",
      },
      read_space_ids: readablePackageSpaceIds,
      space_ids: {
        type: "array",
        items: { type: "string", pattern: SPACE_ID_RE.source },
        description:
          "The spaces the caller reaches where the agent is ACTIVE (spc_ prefix), as the agent's row of `GET /api/orgs/{orgId}/agents` names them: its home first when it is one of them, then in the order of `GET /api/spaces`. Empty when it is active in none of them, the space read from included. Always emitted.",
      },
      message_space_ids: MESSAGE_SPACE_IDS,
    },
  },
  AgentVersion: {
    type: "object",
    required: ["id", "version", "integrity", "artifact_size", "created_by", "createdAt"],
    properties: {
      id: { type: "integer" },
      packageId: { type: "string" },
      version: { type: "string", description: "Semver version string (e.g. 1.0.0)" },
      integrity: { type: "string", description: "SRI integrity hash (sha256-...)" },
      artifact_size: { type: "integer", description: "Artifact ZIP size in bytes" },
      created_by: { type: ["string", "null"] },
      createdAt: { type: ["string", "null"], format: "date-time" },
    },
  },
  // Canonical version detail DTO — the exact shape the `GET .../versions/{version}`
  // endpoints serialize (the per-type GET detail uses a type-specific manifest
  // `$ref`; this generic form is reused by the version create/restore mutation
  // responses so they echo the resulting version resource).
  PackageVersionDetail: {
    type: "object",
    required: ["id", "version", "manifest", "integrity", "artifact_size", "createdAt", "dist_tags"],
    properties: {
      id: { type: "integer", description: "Version row id" },
      version: { type: "string", description: "Semver version string (e.g. 1.0.0)" },
      manifest: {
        type: "object",
        additionalProperties: true,
        description: "Full version manifest (AFPS)",
      },
      content: {
        type: ["string", "null"],
        description: "Primary content file extracted from the version ZIP",
      },
      integrity: { type: "string", description: "SRI integrity hash (sha256-...)" },
      artifact_size: { type: "integer", description: "Artifact ZIP size in bytes" },
      createdAt: { type: ["string", "null"], format: "date-time" },
      dist_tags: { type: "array", items: { type: "string" } },
    },
  },
  // One real file in a package artifact. The index is FLAT — directories are
  // not synthesized; a client derives the tree from the `path` values.
  PackageFileEntry: {
    type: "object",
    required: ["path", "size", "media_kind"],
    properties: {
      path: {
        type: "string",
        description: "Path inside the artifact, relative and normalized (e.g. `skills/a/SKILL.md`)",
      },
      size: { type: "integer", description: "Uncompressed size in bytes" },
      media_kind: {
        type: "string",
        enum: ["text", "binary"],
        description:
          "`text` when the file decodes as strict UTF-8 (files above the 1 MiB inline ceiling are classified by extension instead, since they can never be previewed).",
      },
      inline: {
        type: "string",
        description:
          "Full decoded text, present only for `text` files at most 1 MiB that still fit the response's cumulative inline budget. NEVER truncated: when absent, fetch the file from `GET /api/packages/{scope}/{name}/files/content`.",
      },
    },
  },
  PackageFileIndex: {
    type: "object",
    required: ["object", "data", "hasMore"],
    properties: {
      object: { type: "string", enum: ["list"] },
      data: {
        type: "array",
        items: { $ref: "#/components/schemas/PackageFileEntry" },
        description: "Files in the artifact, sorted by `path`.",
      },
      hasMore: {
        type: "boolean",
        description: "Always `false`: the index is never paginated.",
      },
    },
  },
  // The three edits a draft-tree batch is made of. Named rather than inline so
  // `PackageFileWriteOperation`'s discriminator can actually select one — a
  // discriminator over inline branches selects nothing.
  PackageFileWriteEntry: {
    type: "object",
    required: ["op", "path"],
    additionalProperties: false,
    properties: {
      op: { type: "string", const: "write" },
      path: {
        type: "string",
        minLength: 1,
        maxLength: 1024,
        description:
          "Archive-relative path to write. Creates the entry or replaces it; parent directories are implicit (a path is just a name containing `/`).",
      },
      text: {
        type: "string",
        description:
          "File content, stored as its UTF-8 encoding. Mutually exclusive with `bytes_base64`; exactly one of the two is required.",
      },
      bytes_base64: {
        type: "string",
        description:
          "File content as standard base64 (URL-safe base64 is refused). Mutually exclusive with `text`; exactly one of the two is required.",
      },
    },
  },
  PackageFileDeleteEntry: {
    type: "object",
    required: ["op", "path"],
    additionalProperties: false,
    properties: {
      op: { type: "string", const: "delete" },
      path: {
        type: "string",
        minLength: 1,
        maxLength: 1024,
        description: "Entry to remove. A path the tree does not hold is a `404`.",
      },
    },
  },
  PackageFileMoveEntry: {
    type: "object",
    required: ["op", "from", "to"],
    additionalProperties: false,
    properties: {
      op: { type: "string", const: "move" },
      from: {
        type: "string",
        minLength: 1,
        maxLength: 1024,
        description: "Entry to rename. A path the tree does not hold is a `404`.",
      },
      to: {
        type: "string",
        minLength: 1,
        maxLength: 1024,
        description:
          "New path. A move NEVER overwrites: a destination that is already taken is a `400 path_conflict`, so a rename cannot carry off a file the operation does not name. To replace, `delete` the destination earlier in the same batch.",
      },
    },
  },
  // One edit to a draft file tree. The batch applies these IN ORDER, so a
  // `move` followed by a `write` on the new path is one request.
  PackageFileWriteOperation: {
    oneOf: [
      { $ref: "#/components/schemas/PackageFileWriteEntry" },
      { $ref: "#/components/schemas/PackageFileDeleteEntry" },
      { $ref: "#/components/schemas/PackageFileMoveEntry" },
    ],
    discriminator: {
      propertyName: "op",
      mapping: {
        write: "#/components/schemas/PackageFileWriteEntry",
        delete: "#/components/schemas/PackageFileDeleteEntry",
        move: "#/components/schemas/PackageFileMoveEntry",
      },
    },
  },
  Run: {
    type: "object",
    // Every field a run response carries unconditionally. The list/detail/
    // create handlers all route through `mapEnrichedRun` (services/state/runs.ts),
    // so the enriched join fields (`user_name`, `connections_used`, …) are as
    // guaranteed as the base columns. Only `inline_manifest`, `inline_prompt`,
    // `final_message` (added by `getRunFull`), `can_reply`, `can_message`,
    // `agent_conversation_id` and `question` are detail-only and stay optional. Keeping this list
    // exhaustive lets the SPA consume the generated `Run` type with no cast and lets verify-openapi
    // step 7 guard it against `EnrichedRun` drift.
    required: [
      "id",
      "packageId",
      "userId",
      "endUserId",
      "apiKeyId",
      "orgId",
      "spaceId",
      "scheduleId",
      "status",
      "message",
      "message_withheld",
      "reported_history",
      "input",
      "client_tools",
      "result",
      "model_error",
      "artifacts",
      "checkpoint",
      "error",
      "metadata",
      "generation",
      "generation_override",
      "started_at",
      "completed_at",
      "duration",
      "cost",
      "cost_pricing_status",
      "runNumber",
      "token_usage",
      "version_label",
      "version_ref",
      "model_label",
      "model_source",
      "runner_name",
      "runner_kind",
      "agent_scope",
      "agent_name",
      "runOrigin",
      "contextSnapshot",
      "modelCredentialId",
      "connection_overrides",
      "dependency_overrides",
      "origin_run_id",
      "origin_chat_session_id",
      "origin_tool_call_id",
      "root_run_id",
      "previous_response_id",
      "exchange_id",
      "message_session_id",
      "message_field",
      "of_assistant",
      "tool_call_count",
      "user_name",
      "end_user_name",
      "api_key_name",
      "schedule_name",
      "model_connection_label",
      "run_size",
      "sandbox_egress",
      "connections_used",
      "integrations_unbound",
      "package_ephemeral",
      "unread",
      "file_counts",
      "origin_run",
      "previous_run",
      "answered",
      "answered_by_run_id",
      "sub_runs",
    ],
    properties: {
      id: { type: "string" },
      packageId: {
        type: ["string", "null"],
        description:
          "The agent that ran. `null` once that agent is deleted: the run stays, `agent_scope` and `agent_name` still name it, and it cannot be launched again.",
      },
      userId: {
        type: ["string", "null"],
        description:
          "The member the run acts as: who launched it, or the actor of the schedule that fired it. `null` for an end-user's run.",
      },
      orgId: { type: "string" },
      status: {
        type: "string",
        enum: [...runStatusValues],
        description:
          "`pending`, then `running`, then one of `success`, `input_required` (it ended on a question to the person: neither a success nor a failure), `failed`, `timeout`, `cancelled`. A run that launched child runs stays `running` until they have all ended.",
      },
      message: {
        type: ["object", "null"],
        required: ["text", "files"],
        description:
          "What was said to the agent for this run, apart from its parameters (`input`). Null when nothing was, and when the caller may not read it (`message_withheld`). A message of a conversation with the assistant (`message_session_id`) is here too; its files are the conversation's, and `file_counts` leaves them out.",
        properties: {
          text: { type: "string", description: "As it was sent. Empty when files came alone." },
          files: {
            type: "array",
            items: {
              type: "object",
              required: ["uri", "name", "mime_type", "size"],
              properties: {
                uri: { type: "string", description: "Its `appfile://` address." },
                name: {
                  type: "string",
                  description:
                    "`file` on a run the caller did not launch: `GET /api/files/{id}` gives the name of those whose name they may know.",
                },
                mime_type: {
                  type: "string",
                  description: "`application/octet-stream` where the name is generic.",
                },
                size: { type: "integer", minimum: 0, description: "Bytes." },
              },
            },
          },
        },
      },
      message_withheld: {
        type: "boolean",
        description:
          "Whether this run was given a message that the caller may not read. On a registered agent's run, a caller without `agents:read` reads the one they wrote themselves, from the dashboard, and is only told of the one a schedule, an application or another agent wrote. The names of its files are withheld with it. Always false on an inline run.",
      },
      reported_history: {
        type: ["array", "null"],
        description:
          "The exchanges the application that launched this run says came before its message, oldest first: they took place outside this platform. Null when it reported none, and on a registered agent's run for a caller without `agents:read`.",
        items: {
          type: "object",
          required: ["role", "content"],
          properties: {
            role: { type: "string", enum: ["user", "assistant"] },
            content: { type: "string" },
          },
        },
      },
      input: {
        type: ["object", "null"],
        additionalProperties: true,
        description:
          "The run's resolved input. On a registered agent's run, a caller without `agents:read` does not receive all of it, since it can hold values an editor set or locked: on their own run they receive the fields they gave themselves when they launched it from the dashboard, on any other run `null`. A field they left at its default, or at the value of a run they replayed and had not given there, is not one they gave. It is `null` too when they gave none, or when the run does not record which ones they gave. An inline run's input is always served. The run and a replay use the full input either way.",
      },
      client_tools: {
        type: ["array", "null"],
        description:
          "The tools the application that launched the run declared, and executes itself: a call to one ends the run. `null` when it declared none and sent no result of an earlier call.",
        items: {
          type: "object",
          required: ["name", "parameters"],
          properties: {
            name: { type: "string" },
            description: { type: "string" },
            parameters: {
              type: "object",
              additionalProperties: true,
              description: "The JSON Schema of the call's arguments.",
            },
            strict: { type: "boolean", description: "As the application sent it." },
          },
        },
      },
      result: {
        type: ["object", "null"],
        description:
          "The structured output of the run, and nothing else. `null` while the run is in flight and when none was emitted: an agent that answers in text does so in `final_message`, and produces files as the run's files.",
        properties: {
          output: {
            description:
              "The JSON the agent passed to the `output` tool, which it has when it declares an `output.schema`. A run whose output does not match that schema ends `failed`, the errors in `error` and the output still stored. A payload over 512 KiB is not stored.",
          },
        },
      },
      artifacts: {
        type: ["object", "null"],
        description:
          'What became of the files under `outputs/` when the run ended. `status: "partial"` means at least one file was lost; `failed` names each with a code. It does not change the run\'s `status`: a successful run can be `partial`. `null` when none was reported.',
        required: ["status", "published", "failed"],
        properties: {
          status: { type: "string", enum: ["complete", "partial"] },
          published: {
            type: "integer",
            minimum: 0,
            description: "Count of deliverables the sweep published to durable storage.",
          },
          failed: {
            type: "array",
            description: "Deliverables the sweep could not publish (lost).",
            items: {
              type: "object",
              required: ["name", "code"],
              properties: {
                name: {
                  type: "string",
                  description: "Workspace-relative path of the lost file under `outputs/`.",
                },
                code: {
                  type: "string",
                  description:
                    "Why the file is not there: `file_too_large`, `quota_exceeded`, `conflict`, `upload_failed`, `file_limit`, `listing_truncated`, `unsafe_name` or `listing_failed` (`outputs/` as a whole).",
                },
              },
            },
          },
        },
      },
      // `runs.checkpoint` is a nullable jsonb column — null on every run that
      // never emitted a checkpoint (pending/running/most terminal runs).
      checkpoint: {
        type: ["object", "null"],
        additionalProperties: true,
        description:
          'What the run saved with `pin("checkpoint", …)` for later runs; `null` when it saved none.',
      },
      error: {
        type: ["string", "null"],
        description:
          "The failure as it happened, verbatim — a debugging surface. To say WHY a run failed, branch on `model_error` (and `status`), never on this text.",
      },
      model_error: {
        description:
          "What a run that failed on a model call failed on, classified once when it finalized: `category` (one of `credential_unavailable`, `rate_limited`, `upstream_unavailable`, `invalid_request`, `unknown`), `retryable` (derived from it), the provider's HTTP `status` and its own `message`, each `null` when the failure text carried none. `null` on every other run, and where not recorded. A `cancelled` run was cancelled by a member (`POST /api/runs/{id}/cancel`) or, inside a run tree, because of a run above it; `error` says which.",
        ...MODEL_ERROR_SCHEMA,
      },
      token_usage: {
        description:
          "Snapshot of token consumption for the run, as every runner (PiRunner / remote CLI / GitHub Action) reports it, parsed on ingestion before it is stored. `null` until the run reports usage.",
        oneOf: [{ $ref: "#/components/schemas/TokenUsage" }, { type: "null" }],
      },
      started_at: { type: ["string", "null"], format: "date-time" },
      completed_at: { type: ["string", "null"], format: "date-time" },
      duration: { type: ["integer", "null"], description: "Duration in milliseconds" },
      scheduleId: { type: ["string", "null"] },
      version_label: {
        type: ["string", "null"],
        description:
          "Version label at run time (e.g. '1.0.0'). For draft runs this is the latest published version the draft sits on top of — read `version_ref` to know which definition actually executed.",
      },
      version_ref: {
        type: "string",
        description:
          "Unambiguous reference to the agent definition the run executed: 'draft' when the mutable draft ran with unpublished changes (or the agent has no published version), or the concrete semver (e.g. '2.1.0') when the run executed that published definition (or a draft identical to it).",
      },
      model_label: { type: ["string", "null"], description: "Model label used at run time" },
      model_source: {
        type: ["string", "null"],
        enum: [...MODEL_PAYERS, null],
        description:
          "Who paid for the run's model: 'system' (platform-provided), 'org' (an organization credential) or 'user' (the launching member's own personal credential). Resolved at run creation — an org-default change between triggers applies to subsequent runs unless the run was pinned via the runAgent `modelId` override. `null` on a remote-origin run (its runner brings its own model) and on a run refused before launch.",
      },
      cost: { type: ["number", "null"], description: "Run cost in USD" },
      cost_pricing_status: {
        type: ["string", "null"],
        enum: ["priced", "partial", "unpriced", null],
        description:
          'How much of `cost` is backed by per-token rates. `priced`: every kind of token used had a rate, so the figure is complete. `partial`: cached input had no rate and counted as free, so the figure is a floor. `unpriced`: the model had no rates, and a missing or zero `cost` means "not priced", not "free". `null`: not recorded; never read it as `priced`.',
      },
      endUserId: {
        type: ["string", "null"],
        description: "End-user ID (eu_ prefix) if executed on behalf of an end-user",
      },
      apiKeyId: {
        type: ["string", "null"],
        description: "API key that launched the run; `null` when no API key did.",
      },
      spaceId: {
        type: "string",
        pattern: SPACE_ID_RE.source,
        description: "Space ID (spc_ prefix) that owns this run",
      },
      metadata: {
        type: ["object", "null"],
        description:
          "Extra facts about the run, `null` when none. The platform records `degraded_integrations` (ids of integrations whose calls failed on authentication), `scope_requests` (`{ integration_id, connection_id, scopes }`: scopes a server asked for that the connection lacks) and `unavailable_tools` (`{ integration_id, name, reason }`, selected tools the run could not expose). A module may add its own keys.",
        additionalProperties: true,
      },
      generation: {
        ...NULLABLE_GENERATION,
        description: "Effective generation controls resolved and frozen when the run was created.",
      },
      generation_override: {
        ...NULLABLE_GENERATION,
        description: "Raw per-invocation generation layer, before agent defaults are applied.",
      },
      user_name: {
        type: ["string", "null"],
        description:
          "Display name of the dashboard user who triggered the run (from profiles table)",
      },
      end_user_name: {
        type: ["string", "null"],
        description: "Display name of the end-user (name or externalId fallback)",
      },
      api_key_name: {
        type: ["string", "null"],
        description: "Name of the API key that triggered the run",
      },
      schedule_name: {
        type: ["string", "null"],
        description: "Name of the schedule that triggered the run",
      },
      model_connection_label: {
        type: ["string", "null"],
        description:
          "Name of the model connection the run was launched on (`modelCredentialId`), as it read at launch: a later rename does not change it, nor does the deletion of the connection (`modelCredentialId` then reads `null`). `null` for a built-in or aliased model and for a run launched before the label was recorded. A run served by organization API keys resolves its connection per call, so a later call may be served by the next one when this one is suspended or its quota is exhausted.",
      },
      run_size: {
        ...NULLABLE_RUN_SIZE,
        description:
          "The workload size the run's plan was sized to at launch: the size in force (the space's, else the organization's, else the default size) held under the instance's ceiling, not the one a settings level named. A child run that works in the sandbox of another run records that run's size. `null` for a run launched before the size was recorded.",
      },
      sandbox_egress: {
        type: ["string", "null"],
        enum: [...SANDBOX_EGRESS_MODES, null],
        description:
          "The network ceiling the code the agent runs in its sandbox started under (the instance's `SANDBOX_EGRESS` at launch): `open`, it reaches the Internet; `closed`, it reaches none and only the agent's integrations reach the outside. `null` for a run with no such code (its agent does not declare `@appstrate/sandbox`) and for a run launched before the mode was recorded.",
      },
      runner_name: {
        type: ["string", "null"],
        description:
          "Human-friendly label for the runner that triggered the run — CLI host (`os.hostname()`), GitHub Action workflow, or whatever the caller passes via `X-Appstrate-Runner-Name`. Stamped at INSERT and never updated.",
      },
      runner_kind: {
        type: ["string", "null"],
        description:
          "Free-form classifier driving the dashboard icon (`cli`, `github-action`, …). Sourced from `X-Appstrate-Runner-Kind` or inferred from the auth context.",
      },
      agent_scope: {
        type: ["string", "null"],
        description:
          "Denormalized agent scope at run creation, including the leading `@` (e.g. `@myorg`). Survives rename, delete, or shadow compaction — the global run view falls back to this when the source package is gone.",
      },
      agent_name: {
        type: ["string", "null"],
        description: "Denormalized agent name at run creation (see agent_scope).",
      },
      package_ephemeral: {
        type: "boolean",
        description:
          "True for an inline run (`POST /api/runs/inline`), whose package is a temporary one.",
      },
      file_counts: {
        type: "object",
        description:
          "Files of the run: `input`, the distinct stored files it was given, those its `input` names and those of its message unless it is withheld; `output`, the files it produced.",
        required: ["input", "output"],
        properties: {
          input: {
            type: "integer",
            minimum: 0,
            description: "Distinct stored files the run was given.",
          },
          output: {
            type: "integer",
            minimum: 0,
            description: "Files produced by the run.",
          },
        },
      },
      inline_manifest: {
        type: ["object", "null"],
        description:
          "Inline runs, on a single-run read only: the manifest the run was launched with. `null` once it has been purged (`INLINE_RUN_LIMITS.retention_days`, 30 by default).",
        additionalProperties: true,
      },
      inline_prompt: {
        type: ["string", "null"],
        description:
          "Inline runs, on a single-run read only: the prompt the run was launched with. `null` once it has been purged.",
      },
      final_message: {
        type: ["string", "null"],
        description:
          "Absent from run lists. The text of the agent's last message, on a run that ended without calling `output`. `null` while the run is in flight, when `result` holds an output, and when the run's last turn carries no text.",
      },
      can_reply: {
        type: "boolean",
        description:
          "Only on `GET …/runs/{id}` and on the answer of a cancellation. Whether the caller may open a conversation that replies to this run (`reply_to_run_id` of `POST /api/orgs/{orgId}/chat/sessions`): it was launched for them, by their personal assistant, has ended and kept its transcript, and is not itself a chat message; and neither it nor a run it continues acted in a space they no longer read. Always false outside a dashboard session, during a role preview, and without the chat module.",
      },
      can_message: {
        type: "boolean",
        description:
          "Only where `can_reply` is. Whether the caller may go on with this run by a message: a launch of its agent with `previous_response_id`, `version` set to its `version_ref`, and `message`. The run must be the caller's own: launched by them, by an API key they created, by a schedule of theirs, or for the end-user the request acts as.\n\nIt tells their rights, what the run waits for and what its agent declares. It promises neither that the run has ended nor that a given message will pass: a new request may still have to bring parameters the agent requires. A run that asked a question takes a message even where a new request is impossible, so the value can turn false once the question is answered. A question is answered once: the next message then continues `answered_by_run_id`.\n\nFalse for an inline, remote, child or chat run, a run of a personal assistant, a run that waits for someone else's answer, an agent that cannot run here or that declares no message at that version, a new request to an agent that requires a field its space locks with no value, and a run whose exchange can no longer be read whole: it failed before it started, or an earlier run was deleted or is not the caller's to continue.",
      },
      agent_conversation_id: {
        type: ["string", "null"],
        description:
          "Only where `can_reply` is. The agent conversation of the caller this run is a message of, in their chat (`GET /api/orgs/{orgId}/chat/sessions/{id}`): the run is on the branch that ends on the conversation's last message, and was sent since the conversation was opened. A first message that continues no run is one of them; a run a conversation started from is not. The filter `chat_session_id` of the run lists is another thing: the runs a chat session launched. Null when there is none, and wherever that conversation is not shown to the caller: outside a dashboard session, or without `chat:read` in the run's space.",
      },
      question: {
        type: ["object", "null"],
        description:
          "Only where `can_reply` is. What the run asked before it ended, and who may still answer (`POST /api/runs/{id}/answer`). Null for a run that ended on no question.",
        required: ["asked", "answer", "awaiting", "can_answer", "can_abandon"],
        properties: {
          asked: {
            type: ["object", "null"],
            description: "Null once the run's transcript was deleted: it can only be abandoned.",
            required: ["call_id", "questions"],
            properties: {
              call_id: { type: "string", description: "The `id` of its call in the transcript." },
              questions: { type: "array", items: { $ref: "#/components/schemas/AskedQuestion" } },
            },
          },
          answer: {
            description:
              "How the run `answered_by_run_id` names answers it: one item per question in their order, `skipped`, or `in_message`, by the message that run was given. Null when there is no such run, or once its transcript was deleted.",
            oneOf: [
              {
                type: "object",
                required: ["answers"],
                properties: {
                  answers: {
                    type: "array",
                    items: { $ref: "#/components/schemas/QuestionAnswer" },
                  },
                },
                additionalProperties: false,
              },
              ...["skipped", "in_message"].map((way) => ({
                type: "object",
                required: [way],
                properties: { [way]: { type: "boolean", const: true } },
                additionalProperties: false,
              })),
              { type: "null" },
            ],
          },
          awaiting: {
            type: ["string", "null"],
            enum: ["user", "end_user", "run", "chat", null],
            description:
              "Whom the run waits for: the person (`user`) or the end-user it was launched for, the run or the chat that launched it, and its person or end-user once that launcher was deleted. Null once it was answered or abandoned, and when nobody is left who may answer.",
          },
          can_answer: {
            type: "boolean",
            description:
              "Whether the caller is the one the run waits for and holds the permissions to answer. The launch may still be refused for a reason of its own.",
          },
          can_abandon: {
            type: "boolean",
            description:
              "Whether the caller is the one the run waits for and may end the wait without an answer (`POST /api/runs/{id}/cancel`).",
          },
        },
      },
      unread: {
        type: "boolean",
        description:
          "True when the caller has not read this run yet. Per recipient, so a dashboard user and an end-user see independent state. Drives the unread dot on run rows; `PUT /api/runs/{id}/read` clears it.",
      },
      runNumber: {
        type: ["integer", "null"],
        description:
          "Number of the run among those of its agent in its space, assigned when it is created.",
      },
      // CASING: `runOrigin`/`contextSnapshot` are camelCase on the wire even
      // though they are neither *Id nor timestamp fields (the general rule would
      // make them `run_origin`/`context_snapshot`). This is a documented module
      // carve-out: the run serializer (`services/state/runs.ts`) emits the camel
      // keys verbatim from the Drizzle model, so the spec matches the runtime
      // (spec==runtime invariant). Do not rename without changing the serializer.
      runOrigin: {
        type: ["string", "null"],
        enum: [...runOriginValues, null],
        description:
          "Which runner drives this run: 'platform' (the platform hosts the agent loop) or 'remote' (caller's host via signed events).",
      },
      contextSnapshot: {
        type: ["object", "null"],
        description:
          "Runner-provided execution environment metadata (os, cli version, git sha, ...) stamped at run creation.",
        additionalProperties: true,
      },
      modelCredentialId: {
        type: ["string", "null"],
        description:
          "Id of the model connection the run was launched on. `null` when the model needs none of the organization's or member's connections, and once that connection is deleted (`model_connection_label` keeps its name).",
      },
      connection_overrides: {
        type: ["object", "null"],
        description: `Per-integration connection picks this run was launched with, by its caller or by the schedule that fired it (the launch-override layer). Map of sets: \`{ "@scope/integration": ["<connection_id>", ...] }\` — 0..${MAX_CONNECTIONS_PER_INTEGRATION} connections per integration (\`[]\` = none, see the set schema); each chosen connection carries its own authKey. Under an admin pin or an enforced org default it names additions to the imposed floor, which binds whole whatever it says (\`[]\` = no addition), and a connection outside the floor only when the admin pin allows additions (\`override_outranked\` otherwise); ungoverned, it beats member pins, a soft org default and the fallback. A set is stored as named, imposed ids included: the dashboard writes the additions only.`,
        additionalProperties: connectionIdSetJsonSchema,
      },
      dependency_overrides: {
        type: ["object", "null"],
        description:
          'Per-run dependency version overrides. Flat map: `{ "@scope/skill": "draft" | "<semver|dist-tag>" }`. A `"draft"` value means the run consumed a dependency\'s mutable working copy — so it is NOT reproducible from `version_ref` alone. Null when the run resolved the manifest pins verbatim against published versions.',
        additionalProperties: { type: "string" },
      },
      origin_run_id: {
        type: ["string", "null"],
        description:
          "The run whose tool call launched this run: a call to this platform's MCP server, or to the native `start_run` tool of `@appstrate/platform` (then `root_run_id` is set too). When that run is a chat message, `origin_chat_session_id` names its conversation. Both are null for a launch from REST, the CLI, a schedule or an external MCP client. Set by the platform, never by the caller.",
      },
      origin_chat_session_id: {
        type: ["string", "null"],
        description:
          "The chat conversation whose tool call launched this run. Null when the conversation is deleted, and see `origin_run_id`.",
      },
      origin_tool_call_id: {
        type: ["string", "null"],
        description:
          "The tool call, in the run or conversation of the origin, that launched this run. Set only beside an origin.",
      },
      root_run_id: {
        type: ["string", "null"],
        description:
          "The root of the run tree this run belongs to. Set only on a run launched by its parent run (`origin_run_id`) through the native `start_run` tool of `@appstrate/platform`; null on every other run, a tree's root included. Set by the platform, never by the caller.",
      },
      previous_response_id: {
        type: ["string", "null"],
        description:
          "The run this one continues, as its launch named it. Null on a run that continues none, and once the continued run is deleted: `exchange_id` is then still set.",
      },
      exchange_id: {
        type: ["string", "null"],
        description:
          "The exchange this run is in, the runs that continue each other: the id of the run that opened it. Null on a run that continues none, the opening run included, whose own id is the key of the exchange it opens.",
      },
      message_session_id: {
        type: ["string", "null"],
        description:
          "Set when this run is a message of a chat conversation, to that conversation's id. Only its author reads such a run, signed in to the dashboard; run lists return it with `include_messages`. Null on every other run, those a conversation launched included (`origin_chat_session_id`).",
      },
      message_field: {
        type: ["string", "null"],
        description:
          'The key of `input` that holds what the person said, as the version the run executes names it (`_meta["dev.appstrate/interaction"].message_field`): its agent is made to be talked to. Changing the agent does not change its past runs. A run of a personal assistant has one too (`of_assistant`); a message of a chat conversation (`message_session_id`) holds its text there, not in `input`. Null when the version names none, for a scheduled run that failed before its version was read, and for a run launched before this was recorded.',
      },
      of_assistant: {
        type: "boolean",
        description:
          "Whether the agent was its owner's personal assistant when the run was launched.",
      },
      tool_call_count: {
        type: ["integer", "null"],
        minimum: 0,
        description:
          "The tool calls the run's assistant messages carry, counted as its events are recorded; those of its sub-runs are not included (see `sub_runs`). Null = not recorded: the run was launched before the count existed. Never read `null` as 0.",
      },
      origin_run: {
        type: ["object", "null"],
        description:
          "The run named by `origin_run_id`, for display. Null when no run launched this one, and when the caller may not read that run in the spaces this request covers: the request's own space on `/api/runs*`, agent and schedule routes, every space the caller reaches on `/api/orgs/{orgId}/runs*`. A run launched through the MCP server may have its launcher in another space; `origin_run_id` is then still set.",
        ...RELATED_RUN_SHAPE,
      },
      previous_run: {
        type: ["object", "null"],
        description:
          "The run named by `previous_response_id`, for display. Null when this run continues none or one deleted since (`previous_response_id` is then null too), and when the caller may not read that run in the spaces this request covers (`previous_response_id` is then still set).",
        ...RELATED_RUN_SHAPE,
      },
      answered: {
        type: "boolean",
        description:
          "Whether a run or a chat message continues this run's question, one the caller may not read included. False for a run that asked nothing, or whose question was abandoned.",
      },
      answered_by_run_id: {
        type: ["string", "null"],
        description:
          "On a run that ended on a question, the run that answered it: the first to continue it. Null while none does, when it was answered in a chat, and when the caller may not read that run in the spaces this request covers.",
      },
      sub_runs: {
        type: ["object", "null"],
        description:
          "What the runs below this run in its run tree add up to, at every depth and without the run itself. Null when none is below it. On a tree's root: every run whose `root_run_id` is this run, one whose parent was deleted included; on a run inside a tree: its children and theirs. A run with an `origin_run_id` and no `root_run_id` is counted under no run: it was launched through the MCP server, or the root of its tree was deleted.",
        required: RUN_SUMS_REQUIRED,
        properties: {
          ...RUN_SUMS_PROPERTIES,
          total: { ...RUN_SUMS_PROPERTIES.total, minimum: 1 },
        },
      },
      connections_used: {
        type: ["array", "null"],
        description:
          "The connections the run was given, one entry each: an integration bound to several has several entries. `null` when it was given none.",
        items: {
          type: "object",
          required: ["integration_package_id", "label", "account_id", "source", "level"],
          properties: {
            integration_package_id: { type: "string" },
            label: { type: "string", description: "The connection's label, copied at kickoff." },
            account_id: {
              type: "string",
              description: "Its account identifier, copied at kickoff.",
            },
            source: {
              type: "string",
              enum: [...CONNECTION_RESOLUTION_SOURCES],
              description: "The cascade layer that bound the connection.",
            },
            level: {
              type: ["string", "null"],
              enum: [...GOVERNANCE_LEVELS, null],
              description:
                "Where the admin pin or default that bound the connection (`source` `admin_pin`, `org_default`, `org_default_enforced`) is stored: `space` (the run's space's own) or `organization` (the organization's, inherited by a team space). `null` on any other `source`, and on a run recorded before the level was.",
            },
          },
        },
      },
      integrations_unbound: {
        type: ["array", "null"],
        description:
          "Declared integrations this run started without, or served without a credential (`integration_served_without_connection`; never on a remote run, whose runner calls no server without a credential, so such an integration is `not_connected` there), and why — the launch `warnings` recorded at kickoff, without their candidate or auth detail. In declaration order; empty when every one was bound; null when the run recorded none (no connection resolution ran, or the run predates the record).",
        items: {
          type: "object",
          required: ["integration_package_id", "code", "source"],
          properties: {
            integration_package_id: { type: "string" },
            code: extensibleEnum(CONNECTION_RESOLUTION_WARNING_CODES, {
              description: "The launch warning's code (see ConnectionResolutionWarning).",
            }),
            source: {
              type: ["string", "null"],
              enum: [...CONNECTION_RESOLUTION_SOURCES, null],
              description:
                "The cascade layer that chose no connection, on `integration_unbound`; null otherwise.",
            },
          },
        },
      },
    },
  },
  Schedule: {
    type: "object",
    // Every schedule response routes through `toSchedule` + `enrichSchedules`
    // (services/scheduler.ts) — list, detail, create, and update all return the
    // actor-enriched shape — so the full field set is guaranteed. Exhaustive
    // `required` lets the SPA drop its `as EnrichedSchedule` casts and lets
    // verify-openapi step 7 guard it against `EnrichedSchedule` drift.
    required: [
      "id",
      "packageId",
      "userId",
      "endUserId",
      "orgId",
      "spaceId",
      "name",
      "enabled",
      "disabled_reason",
      "cron_expression",
      "timezone",
      "message",
      "input",
      "generation_config_override",
      "model_id_override",
      "version_override",
      "connection_overrides",
      "dependency_overrides",
      "last_run_at",
      "next_run_at",
      "createdAt",
      "updatedAt",
      "agent_name",
      "actor_name",
      "actor_type",
      "running_runs",
      "unread_count",
      "last_run_number",
    ],
    properties: {
      id: { type: "string" },
      packageId: { type: "string" },
      userId: { type: ["string", "null"], description: "Member actor the schedule runs as" },
      endUserId: { type: ["string", "null"], description: "End-user actor the schedule runs as" },
      orgId: { type: "string" },
      spaceId: {
        type: "string",
        pattern: SPACE_ID_RE.source,
        description: "Space ID (spc_ prefix) that owns this schedule",
      },
      name: { type: ["string", "null"] },
      enabled: { type: "boolean" },
      disabled_reason: {
        type: ["string", "null"],
        enum: [...scheduleDisabledReasonValues, null],
        description:
          "Why the system disabled the schedule; `null` while `enabled` is true and when a write switched it off. Re-enabling it clears the reason.\n\n- `actor_invalid`: a fire found that its actor can no longer run agents in this space.\n- `actor_left_org`: its member actor left or was removed from the organization.\n- `connection_deleted`: a connection named in `connection_overrides` was deleted. On a schedule of the connection's owner, an integration left with no connection loses its key: re-enabling resolves it through the other layers, so check `connection_overrides` first. On another actor's schedule the id stays, and re-enabling needs a new choice while the connection stays unreachable. It also marks a schedule whose owner's member pin, emptied by the deletion, alone named a set.\n- `connection_unshared`: a connection of another actor, named in `connection_overrides`, stopped being shared. The id stays, and re-enabling needs a new choice while the connection stays unreachable.\n- `connection_out_of_client_reach`: the OAuth client behind a named connection no longer reaches the space. The id stays, and re-enabling needs a new choice while the connection stays unreachable.\n- `connection_set_unnamed`: a removed pin or organization default leaves nothing naming an integration's set, or an imposed set was removed while `connection_overrides` strictly narrowed it, so the fire would bind fewer connections than written. Re-enabling follows the schedule write rules.\n- `connection_choice_invalid`: a fire was refused over the schedule's own connection choice: a set left to choose (`must_choose_connection`), or one naming a connection the actor cannot reach (`override_connection_unavailable`), outside what an admin pin or enforced default allows (`override_outranked`), above the per-integration cap (`connection_set_too_large`), serving none of the selected tools (`auth_serves_no_selected_tool`), or empty for a required integration (`required_integration_unbound`). It stays disabled even if the cause is undone: re-enable it through the schedule write. A schedule run as another member can also be re-enabled once that member pins a connection, or a writer names a shared one.\n- `package_removed`: the agent is no longer available in the space (its share or offer was withdrawn, or its home moved away). Re-enabled, every fire fails until the agent is available there again.",
      },
      cron_expression: { type: "string" },
      timezone: { type: "string" },
      message: {
        type: ["object", "null"],
        required: ["text"],
        description:
          "What each run it fires says to the agent, apart from its parameters (`input`). Null: nothing.",
        properties: { text: { type: "string" } },
      },
      input: { type: ["object", "null"], additionalProperties: true },
      generation_config_override: NULLABLE_GENERATION,
      model_id_override: { type: ["string", "null"] },
      version_override: { type: ["string", "null"] },
      connection_overrides: {
        type: ["object", "null"],
        description: `Per-integration connection picks frozen on the schedule row (the launch-override layer of every fire). Map of sets: \`{ "@scope/integration": ["<connection_id>", ...] }\`, 0..${MAX_CONNECTIONS_PER_INTEGRATION} per integration (\`[]\` = none, see the set schema). Replayed on every fire. Under an admin pin or an enforced org default it names additions to the imposed floor, which binds whole whatever it says (\`[]\` = no addition), and a connection outside the floor only when the admin pin allows additions (\`override_outranked\` otherwise); ungoverned, it beats member pins, a soft org default and the fallback. A set is stored as named, imposed ids included: the dashboard writes the additions only.`,
        additionalProperties: connectionIdSetJsonSchema,
      },
      dependency_overrides: {
        type: ["object", "null"],
        description:
          'Per-dependency version overrides frozen on the schedule row. Flat map: `{ "@scope/dep": "draft" | "<semver|dist-tag>" }`; keys may name a declared skill OR integration. Forwarded to each fired run\'s `dependency_overrides` so a scheduled run resolves its dependencies exactly as the schedule froze them.',
        additionalProperties: { type: "string" },
      },
      last_run_at: { type: ["string", "null"], format: "date-time" },
      next_run_at: { type: ["string", "null"], format: "date-time" },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
      agent_name: {
        type: "string",
        description:
          "Display name of the scheduled agent: its draft manifest's `display_name`, else its package id — the name the package catalog shows.",
      },
      actor_name: { type: ["string", "null"], description: "Display name of the schedule actor" },
      actor_type: { type: ["string", "null"], enum: ["user", "end_user", null] },
      running_runs: {
        type: "integer",
        minimum: 0,
        description: "Runs of this schedule currently pending or running.",
      },
      unread_count: {
        type: "integer",
        minimum: 0,
        description:
          "Runs of this schedule the CALLER has not read yet. Scoped to the requesting actor, like `EnrichedRun.unread`.",
      },
      last_run_number: {
        type: "integer",
        minimum: 0,
        description: "Highest run number this schedule ever produced; 0 when it never fired.",
      },
    },
  },
  ApiKeyInfo: {
    type: "object",
    // created_by/expiresAt/lastUsedAt/revokedAt are always emitted by
    // listApiKeys (nullable columns, always selected). created_by_name stays
    // optional (omitted when the creator is unknown).
    required: [
      "id",
      "name",
      "keyPrefix",
      "scopes",
      "created_by",
      "expiresAt",
      "lastUsedAt",
      "revokedAt",
      "createdAt",
    ],
    properties: {
      id: { type: "string" },
      name: { type: "string" },
      keyPrefix: {
        type: "string",
        description: "The first characters of the key, for identification: `apst_` + 8.",
      },
      scopes: {
        type: "array",
        items: { type: "string" },
        description: "Permission scopes granted to this API key.",
      },
      created_by: { type: ["string", "null"] },
      created_by_name: { type: "string" },
      expiresAt: { type: ["string", "null"], format: "date-time" },
      lastUsedAt: { type: ["string", "null"], format: "date-time" },
      revokedAt: { type: ["string", "null"], format: "date-time" },
      createdAt: { type: "string", format: "date-time" },
    },
  },
  OrgPackageItem: ORG_PACKAGE_ITEM_SCHEMA,
  IntegrationIndexItem: {
    ...ORG_PACKAGE_ITEM_SCHEMA,
    required: [...ORG_PACKAGE_ITEM_SCHEMA.required, "source_kind", "server", "authenticated"],
    properties: {
      ...ORG_PACKAGE_ITEM_SCHEMA.properties,
      source_kind: {
        type: "string",
        enum: ["local", "remote", "none"],
        description:
          "The manifest's `source.kind`: `local` runs the MCP server the integration archive carries, in the sandbox, `remote` reaches a hosted MCP server, `none` has no MCP backing (the platform calls the service's API itself).",
      },
      server: {
        type: ["object", "null"],
        required: ["type", "entry_point"],
        properties: {
          type: { type: "string", description: "Runtime: `node`, `python`, `binary` or `uv`." },
          entry_point: {
            type: "string",
            description: "Path of the server entry point inside the integration archive.",
          },
        },
        description:
          "`source.server` of a `local` integration — the runtime and entry point of the MCP server its archive carries. `null` for any other source.",
      },
      authenticated: {
        type: "boolean",
        description:
          "Whether the integration declares `auths`. `false` for an unauthenticated integration (AFPS §7.2): it injects no credential and binds no connection.",
      },
    },
  },
  OrgPackageItemDetail: {
    type: "object",
    // Always emitted by buildPackageDetailDto. `content` is present but the
    // draft_content column is nullable, so it is required-but-nullable. The
    // detail endpoint does not emit `used_by_agents`/`created_by_name`/`scope`
    // (the shared-type marks those optional on the detail shape).
    required: [
      "id",
      "source",
      "createdAt",
      "updatedAt",
      "name",
      "icon",
      "description",
      "content",
      "created_by",
      "version",
      "auto_installed",
      "forked_from",
      "home_space_id",
      "home_writable",
      "home_deletable",
      "home_shareable",
      "space_ids",
      "read_space_ids",
      "dependents",
      "definition",
    ],
    properties: {
      availability: {
        oneOf: [{ $ref: "#/components/schemas/PackageAvailability" }, { type: "null" }],
        description:
          "The library's projection for the space this detail was read from (`PackageAvailability`): why the package is placed here, whether the space runs it, and whether this caller may offer it to the organization; null when the package is not placed in the space the detail was read from. Emitted by `GET` alone, and omitted where the package is placed but the caller lacks the type's `read` in that space; the resource a write echoes omits it.",
      },
      id: { type: "string" },
      orgId: {
        type: ["string", "null"],
        description: "Owning organization ID (null for system packages)",
      },
      name: {
        type: "string",
        description:
          "The package's name: its DRAFT manifest's `display_name`, else its id — the name the index shows, for every reader, whichever `definition` the rest of the response is projected from.",
      },
      icon: {
        type: ["string", "null"],
        description:
          "The package's icon: its DRAFT manifest's `icon` (an Iconify id or an image URL), `null` when it declares none — the icon the index shows, for every reader, whichever `definition` the rest of the response is projected from.",
      },
      description: { type: ["string", "null"] },
      definition: {
        type: "string",
        enum: ["draft", "published"],
        description:
          "The definition that `content`, `manifest` and the fields read from them (`description`, `version`, `manifest_name`) come from: `draft` is the working copy, `published` a published version, the `latest` one or the one `version` names.\n\n" +
          'Without `version`, a caller who may write the package receives its draft, and everybody else its latest published version. When nothing is published, everybody receives the draft: `definition: "draft"` with `home_writable: false` means that the package was never published and is shown read-only.',
      },
      content: {
        type: ["string", "null"],
        description:
          "The package's primary content: `SKILL.md` for a skill, `INTEGRATION.md` for an integration, the manifest text for an integration published without one. Read from the draft or from the published archive according to `definition`.",
      },
      source: { type: "string", enum: [...packageSourceValues] },
      created_by: { type: ["string", "null"] },
      auto_installed: { type: "boolean" },
      version: { type: ["string", "null"], description: "Manifest version (semver)" },
      manifest: { type: "object", additionalProperties: true, description: "Full manifest object" },
      manifest_name: {
        type: ["string", "null"],
        description: "Manifest name (@scope/name) — may differ from package ID",
      },
      version_count: {
        type: "integer",
        description: "Number of published versions",
      },
      has_unarchived_changes: {
        type: "boolean",
        description: "Whether the active version has changes not yet archived as a version",
      },
      forked_from: { type: ["string", "null"], description: "Source package ID if forked" },
      ...PACKAGE_HOME_PROPERTIES,
      read_space_ids: readablePackageSpaceIds,
      space_ids: {
        type: "array",
        items: { type: "string", pattern: SPACE_ID_RE.source },
        description:
          "The spaces the caller reaches where the package is ACTIVE (spc_ prefix), as its row of `GET /api/orgs/{orgId}/packages/{skills|integrations}` names them: its home first when it is one of them, then in the order of `GET /api/spaces`. Empty when it is active in none of them, the space read from included. Always emitted.",
      },
      dependents: {
        type: "array",
        description:
          "Every package of the organization whose draft manifest declares this one as a dependency, in any dependency map and whatever its type (an agent, or a skill declaring a skill or an integration), never the package itself, ordered by id. The same list whatever the caller may read: it names packages the caller may not open. While it is not empty, deleting the package answers `409 in_use`. The index's `used_by_agents` counts the distinct agents among them.",
        items: {
          type: "object",
          required: ["id", "display_name", "type"],
          properties: {
            id: { type: "string" },
            display_name: {
              type: "string",
              description: "The dependent's draft manifest `display_name`, else its id.",
            },
            type: { type: "string", enum: [...packageTypeValues] },
          },
        },
      },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  ModelProviderCredential: {
    type: "object",
    required: [
      "id",
      "label",
      "apiShape",
      "base_url",
      "source",
      "authMode",
      "owner_type",
      "owner_id",
      "owner_name",
      "allowed_actions",
      "config_id",
      "serving_rank",
      "suspended",
      "suspended_at",
      "suspended_by",
      "quota_exhausted",
      "serves_model_ids",
      "created_by",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      id: { type: "string" },
      label: { type: "string" },
      apiShape: {
        type: ["string", "null"],
        description:
          "Protocol family. `null` for a built-in credential whose every model is managed — the binding is not exposed, so the endpoint doesn't reveal the provider.",
      },
      base_url: {
        type: ["string", "null"],
        description:
          "Endpoint base URL. `null` for a managed-only built-in credential (see apiShape).",
      },
      source: { type: "string", enum: ["built-in", "custom"] },
      authMode: { type: "string", enum: ["api_key", "oauth2"] },
      providerId: {
        type: ["string", "null"],
        description:
          "Canonical providerId backing the credential. Always set for a `custom` credential (the model form matches a custom endpoint's saved keys on it); `null` for a `built-in` one, whose backing is hidden.",
      },
      oauth_email: { type: ["string", "null"] },
      needs_reconnection: { type: "boolean" },
      ...NEEDS_RECONNECTION_RECORD_PROPERTIES,
      owner_type: {
        type: "string",
        enum: [...MODEL_CREDENTIAL_OWNERS],
        description:
          "`user` for a personal credential, usable and editable by `owner_id` only; `org` for an organization or built-in credential.",
      },
      owner_id: {
        type: ["string", "null"],
        description: "The owning member's user id for a personal credential; `null` for `org`.",
      },
      owner_name: {
        type: ["string", "null"],
        description: "Display name of `owner_id`; `null` for `org`.",
      },
      allowed_actions: {
        type: "array",
        items: { type: "string", enum: ["edit", "delete", "test", "reconnect"] },
        description:
          "What the caller may do with this credential.\n\n" +
          "- **Built-in credential:** `test` with `model-provider-credentials:read`.\n" +
          "- **Organization credential:** `edit` with `model-provider-credentials:write`, `delete` with `model-provider-credentials:delete`, `test` with `model-provider-credentials:read`.\n" +
          "- **Personal credential:** `edit` for its owner with `model-provider-credentials:connect` or `model-provider-credentials:write`; `delete` for its owner with `model-provider-credentials:connect`, or for anybody with `model-provider-credentials:delete`; `test` for its owner with `model-provider-credentials:connect` or `model-provider-credentials:read`.\n" +
          "- **OAuth credential:** also `reconnect` for whoever may `edit` it, whether or not `needs_reconnection` is true. It pairs the credential again in place (`POST /api/model-providers-oauth/pairing` with `credentialId`).\n\n" +
          "A model configuration is served by one side, `provided_by`. A credential of the other side serves nothing and allows at most `edit` and `delete`.",
      },
      config_id: {
        type: ["string", "null"],
        format: "uuid",
        description:
          "The model configuration this connection serves (`GET /api/model-configs`); `null` for a built-in credential.",
      },
      suspended: {
        type: "boolean",
        description:
          "Set aside by whoever may `edit` it (`PATCH` with `suspended`): it serves no call and the next connection of its configuration does, until it is resumed. Its secret stays stored and refreshed, and `test` still reaches it. Always `false` on a built-in credential.",
      },
      serving_rank: {
        type: ["integer", "null"],
        minimum: 1,
        description:
          "Position among the connections of its side (the organization's, or one member's own) that serve now, in the order they are tried: `1` serves first. Subscriptions come before API keys, then the oldest, then the lowest id. `null` on a connection that serves nothing (suspended, dead, or of the side its configuration is not provided by) and on a built-in credential.",
      },
      suspended_at: {
        type: ["string", "null"],
        format: "date-time",
        description: "When it was set aside; `null` unless `suspended`.",
      },
      suspended_by: {
        type: ["string", "null"],
        description:
          "The user who set it aside; `null` unless `suspended`, when a delegate (an API key or an end user) did it, and once that user is deleted.",
      },
      quota_exhausted: {
        type: ["object", "null"],
        required: ["until", "scope"],
        properties: {
          until: {
            type: "string",
            format: "date-time",
            description:
              "When it is tried again, as the provider announced it, or one hour after the refusal when it announced nothing. With the scope `model`, the latest time of the exhausted models.",
          },
          scope: {
            type: "string",
            enum: ["connection", "model"],
            description:
              "`connection`: the quota of every model is exhausted. `model`: that of at least one model, the others still serve. The models are not named.",
          },
        },
        description:
          "Set while the provider reports an exhausted quota. Until then the next connection of its configuration serves instead; when every one is exhausted, the first is still tried. It keeps its `serving_rank`. A successful call, a new key, a reconnection or a resume clears it before its time. `null` when no quota is known to be exhausted, on a connection that serves nothing (suspended, dead, or of the side its configuration is not provided by) and on a built-in credential.",
      },
      serves_model_ids: {
        type: "array",
        items: { type: "string" },
        description:
          "The ids of its configuration's models this connection can serve (its offer: a gateway serves any id, a subscription its catalog's). `[]` on a built-in credential, on a suspended one, and on one of the side its configuration is not provided by.",
      },
      created_by: { type: ["string", "null"] },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  ModelConfig: {
    type: "object",
    required: [
      "id",
      "providerId",
      "provider_name",
      "label",
      "base_url",
      "provided_by",
      "accepts",
      "org_connection",
      "own_connection",
      "personal_connection_count",
      "pinned_agent_count",
      "pinned_schedule_count",
      "model_count",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      id: { type: "string", format: "uuid" },
      providerId: {
        type: "string",
        description:
          "The family's representative provider (`anthropic` serves Anthropic keys and Claude Code subscriptions), or the gateway provider.",
      },
      provider_name: { type: ["string", "null"] },
      label: { type: "string" },
      base_url: {
        type: ["string", "null"],
        description: "The endpoint of a gateway configuration; `null` for a catalog provider.",
      },
      provided_by: {
        type: "string",
        enum: [...MODEL_CONFIG_PROVIDED_BY],
        description:
          "Whose connections serve its models. `organization` — the organization's connections, for every caller; `members` — each member's own connection, for that member only: schedules, API keys and end users cannot use its models, which never back an alias (one may be the organization default, refused to those callers). A connection of the other side serves nothing (`serves_model_ids: []`).",
      },
      accepts: {
        type: "array",
        description: "The providers whose connections fit this configuration, API keys first.",
        items: {
          type: "object",
          required: ["providerId", "displayName", "authMode"],
          properties: {
            providerId: { type: "string" },
            displayName: { type: "string" },
            authMode: { type: "string", enum: ["api_key", "oauth2"] },
          },
        },
      },
      org_connection: {
        type: "string",
        enum: [...MODEL_CONFIG_CONNECTION_STATES],
        description:
          "`active` — a live organization connection in service; `needs_reconnection` — the ones in service are all dead; `suspended` — every one is suspended; `none` — no organization connection.",
      },
      own_connection: {
        type: "string",
        enum: [...MODEL_CONFIG_CONNECTION_STATES],
        description:
          "The caller's own personal connections, read as `org_connection` reads the organization's, on a configuration provided by members only: `none` on one provided by the organization (a personal connection serves nothing there), and for a caller who pays with no personal connection (an API key, an end user).",
      },
      personal_connection_count: {
        type: ["integer", "null"],
        minimum: 0,
        description:
          "The number of distinct members holding at least one personal connection of this configuration, whatever its `provided_by` (on one provided by the organization they serve nothing); `null` unless the caller holds `model-provider-credentials:read`.",
      },
      pinned_agent_count: {
        type: ["integer", "null"],
        minimum: 0,
        description:
          "The number of distinct agents whose settings select a model of this configuration, in a space where the agent is switched on or at the organization's level; `null` unless the caller holds `model-provider-credentials:read`.",
      },
      pinned_schedule_count: {
        type: ["integer", "null"],
        minimum: 0,
        description:
          "The number of enabled schedules of an agent active in their space whose effective model — their own model override, else the agent's model in that space, else the agent's model at the organization's level, else the organization default — is a model of this configuration (a schedule of an agent switched off in its space is excluded); `null` unless the caller holds `model-provider-credentials:read`.",
      },
      model_count: { type: "integer", minimum: 0 },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  OrgModel: {
    type: "object",
    required: [
      "id",
      "label",
      "apiShape",
      "providerId",
      "provider_name",
      "pi_provider",
      "pi_dialect",
      "base_url",
      "modelId",
      "generation",
      "enabled",
      "is_default",
      "needs_reconnection",
      "aliased",
      "iconUrl",
      "source",
      "config_id",
      "billed_to",
      "created_by",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      id: { type: "string" },
      label: { type: "string" },
      apiShape: {
        type: ["string", "null"],
        description:
          "Protocol family. `null` for managed models (`aliased: true`) — binding not exposed.",
      },
      providerId: {
        type: ["string", "null"],
        description:
          "The credential's provider id (e.g. `anthropic`, `claude-code`, `codex`). Distinguishes subscription providers that share an `apiShape` with an API-key provider so clients route them to the right proxy path. The configuration's provider when no connection serves the model for the caller, so a client knows which provider a connection must come from. `null` for managed models — binding not exposed.",
      },
      provider_name: {
        type: ["string", "null"],
        description:
          "The provider's human display name resolved from the model-provider registry by `providerId` (e.g. `OpenCode Go`, `OpenAI`). The authoritative label for grouping/badging a model by provider — `apiShape` is ambiguous (OpenCode Go and OpenAI both use `openai-completions`), so do NOT derive a provider label from it. `null` for managed models (binding not exposed) and for rows whose `providerId` has no registry entry.",
      },
      pi_provider: {
        type: ["string", "null"],
        description:
          "Key of the Pi model-registry provider this model is served through (e.g. `moonshotai` for `moonshot`): the provider a client builds its Pi model under. `null` for a gateway (`openai-compatible`, `anthropic-compatible`), which has no registry record, and for managed models — binding not exposed.",
      },
      pi_dialect: {
        type: ["object", "null"],
        description:
          "What the Pi model registry records about this model's request dialect, for a client that builds its own Pi model. Opaque: Pi's own vocabulary, handed to the Pi SDK as is. A Claude 4.7 or later behind an `anthropic-compatible` gateway carries how Anthropic's own record thinks and whether it takes a temperature, when its model id names it. `null` for any other model the registry does not record and for managed models — binding not exposed.",
        additionalProperties: true,
      },
      base_url: {
        type: ["string", "null"],
        description: "Provider endpoint. `null` for managed models — binding not exposed.",
      },
      modelId: {
        type: ["string", "null"],
        description: "Upstream model id. `null` for managed models — not exposed.",
      },
      generation: {
        oneOf: [{ $ref: "#/components/schemas/ModelGenerationCapabilities" }, { type: "null" }],
        description:
          "Generation controls supported by the backing model. Null for managed aliases whose binding is hidden.",
      },
      input: {
        type: ["array", "null"],
        items: { type: "string", enum: [...MODEL_INPUT_MODALITIES] },
      },
      contextWindow: { type: ["integer", "null"] },
      maxTokens: { type: ["integer", "null"] },
      reasoning: { type: ["boolean", "null"] },
      enabled: { type: "boolean" },
      is_default: { type: "boolean" },
      needs_reconnection: {
        type: "boolean",
        description:
          "True when nothing serves the model for the caller and a connection of its configuration that would is dead — a subscription flagged as needing reconnection, or (either auth mode) a stored secret that no longer decrypts. Read for the caller, like `billed_to`. The model is listed so it can be inspected or deleted, but it is not usable for inference until that connection is reconnected, and it cannot be made the organization default. Always false for built-in models, which read their key from the environment.",
      },
      aliased: {
        type: "boolean",
        description:
          "Managed-model flag. When true, the binding (`modelId`, `apiShape`, `base_url`, `config_id`, capabilities/cost) is not exposed in this projection — these fields are `null`; render a managed badge.",
      },
      iconUrl: {
        type: ["string", "null"],
        description:
          "Display-icon key for the UI (a client provider-icon key, e.g. `anthropic`, `openai`). A deliberate public choice on the model — decoupled from the provider, so a managed model can show an icon without exposing its binding. `null` means resolve the icon from the (visible) `apiShape`/`base_url`, or fall back to a generic icon.",
      },
      source: { type: "string", enum: ["built-in", "custom"] },
      config_id: {
        type: ["string", "null"],
        format: "uuid",
        description:
          "The model configuration the model belongs to (`GET /api/model-configs`): its connections serve it. `null` for a built-in model, and for managed models — the configuration names the provider.",
      },
      billed_to: {
        type: ["string", "null"],
        enum: [...MODEL_PAYERS, null],
        description:
          "Who pays for a call to this model, for the caller: whose connection of its configuration would serve the caller now. `system` — a built-in model, paid by the platform. `user` — one of the caller's own connections, for a model of a configuration provided by each member (`provided_by: members`; a managed model never is). `org` — an organization connection, for a model of a configuration provided by the organization. `null` — no connection serves it for the caller: a spend is refused (`409 model_credential_required`), or, when one that would is dead, `needs_reconnection` is true. Read for runs and chat: the public LLM proxy (`/api/llm-proxy`, used by remote runs) never serves a subscription.",
      },
      cost: {
        type: ["object", "null"],
        description: "Cost in USD per million tokens",
        properties: {
          input: { type: "number" },
          output: { type: "number" },
          cacheRead: { type: "number" },
          cacheWrite: { type: "number" },
          tiers: {
            type: "array",
            maxItems: MAX_TOKEN_USAGE_TIERS,
            items: { $ref: "#/components/schemas/ModelCostTier" },
          },
        },
      },
      created_by: { type: ["string", "null"] },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  TestResult: {
    type: "object",
    required: ["ok", "latency"],
    properties: {
      ok: { type: "boolean" },
      latency: { type: "number", description: "Response time in milliseconds" },
      error: {
        type: "string",
        description:
          "Error code if the test failed: `AUTH_FAILED`, `RATE_LIMITED`, `PROVIDER_ERROR`, `BLOCKED_URL`, `NEEDS_RECONNECTION`, or a transport failure (`TIMEOUT`, `DNS_ERROR`, `CONNECTION_REFUSED`, `CONNECTION_RESET`, `TLS_ERROR`, `NETWORK_ERROR`).",
      },
      message: { type: "string", description: "Human-readable error message" },
      status: {
        type: "integer",
        description:
          "Upstream HTTP status when the provider answered at all — distinguishes 429 (retry later) from 404 (model not served).",
      },
    },
  },
  IntegrationCredentialsResponse: {
    type: "object",
    description:
      "Live per-auth HTTP delivery plans, and the upstreams each auth covers, for an active integration. Never the connection's stored fields: a delivery plan holds the one value the proxy injects. Returned by both `GET /internal/integration-credentials/{scope}/{name}` and `POST .../refresh` (identical shape). Feeds the sidecar's MITM `MitmCredentialSource.current()` + `.deliveryPlans()`. All wire keys are snake_case per AFPS (see `docs/CASING_CONVENTIONS.md` — internal sidecar↔platform endpoints share the Zone 1 default).",
    required: ["auths", "delivery_plans"],
    properties: {
      auths: {
        type: "array",
        items: {
          type: "object",
          required: ["auth_key", "auth_type", "authorized_uris"],
          properties: {
            auth_key: { type: "string" },
            auth_type: { type: "string" },
            authorized_uris: { type: "array", items: { type: "string" } },
          },
        },
      },
      delivery_plans: {
        type: "object",
        additionalProperties: {
          type: "object",
          required: ["in", "name", "prefix", "value", "allow_server_override"],
          properties: {
            in: { type: "string", enum: ["header", "query"] },
            name: { type: "string" },
            prefix: { type: "string" },
            value: { type: "string" },
            allow_server_override: { type: "boolean" },
          },
        },
      },
      rejection_streak: {
        type: "integer",
        minimum: 1,
        description:
          "Consecutive upstream rejections counted against this non-OAuth2 connection; omitted when none. The sidecar journals its next successful call on the credential with that credential's revision (`POST /internal/integration-calls`), which ends the streak.",
      },
      credential_revision: {
        type: "string",
        description:
          "Opaque revision of the stored credential this payload carries (a short digest of its ciphertext; every credential write changes it). The sidecar sends it back as `credential_revision` on `/refresh` and on a streak-ending record of `/internal/integration-calls`, so a rejection or a success is applied to this credential only. Omitted on a connect run's empty payload.",
      },
    },
  },
  IntegrationAgentResolution: {
    type: "object",
    description:
      "What the next run of an agent does with one integration, for this caller: the connections it binds, the ones to choose from, and the pin or block an administrator set. It is computed as at launch, without any launch choice (`connection_overrides`), so `source` is never `run_override` nor `schedule_override`.\n\n" +
      "**When an administrator decides**, by an admin pin or else an enforced organization default, every connection named there is bound. Only an admin pin that allows additions, with no enforced default, lets the caller add connections they can reach (`additional_connections_allowed`): the launch choice, else their own pin. Without that permission, a launch choice outside the set is `override_outranked`.\n\n" +
      "**Otherwise the first of these that names connections decides:** the launch choice, the caller's pin, the organization default, then the caller's only own connection that serves the agent. Several own connections are `must_choose_connection`, and a connection another member shares is never bound without an explicit choice.\n\n" +
      `**Checks.** More than ${MAX_CONNECTIONS_PER_INTEGRATION} connections in all is \`connection_set_too_large\`. Each bound connection is then checked for its health and its scopes.\n\n` +
      "**Where a connection comes from.** When an administrator decides, the set is `admin_pinned_connection_ids` if there is an admin pin, else `org_default_connection_ids`; every other id of `resolved_connection_ids` is an addition, here from `member_pinned_connection_ids`. Otherwise the whole set comes from `source`.",
    required: [
      "source",
      "level",
      "error_code",
      "warning",
      "resolved_connection_ids",
      "resolved_missing_scopes",
      "admin_pinned_connection_ids",
      "member_pinned_connection_ids",
      "org_default_connection_ids",
      "org_default_enforced",
      "additional_connections_allowed",
      "can_add_connection",
      "candidates",
    ],
    properties: {
      source: {
        type: ["string", "null"],
        enum: [...CONNECTION_RESOLUTION_SOURCES, null],
        description:
          "The rule that bound the first connection, or the rule whose choice failed. When an administrator decides, it is `admin_pin` or `org_default_enforced`, whatever was added to their set. A run's `resolved_connections` gives the source of each connection.\n\n" +
          "It names the failing rule on `pinned_connection_unavailable`, `override_connection_unavailable`, `override_outranked`, `required_integration_unbound`, `needs_reconnection`, `insufficient_scopes`, `excess_scopes` and `auth_serves_no_selected_tool`.\n\n" +
          "It is `null` when:\n\n" +
          "- no rule bound anything (`not_connected`, `must_choose_connection`, `auth_key_mismatch`, `auth_key_serves_no_selected_tool`, `auth_key_on_unauthenticated_integration`, `integration_not_active`);\n" +
          "- the choice is to bind none (`[]`): `warning.source` names the rule that made it;\n" +
          "- the run serves the integration without a credential: `warning.code` is `integration_served_without_connection` and `error_code` is `null`;\n" +
          "- the integration's manifest could not be loaded: `error_code` is `null` too.",
      },
      level: {
        type: ["string", "null"],
        enum: [...GOVERNANCE_LEVELS, null],
        description:
          "Where the admin pin or default `source` names is stored: `space` (this space's own) or `organization` (the organization's, inherited by a team space that sets none). `null` on any other `source`.",
      },
      error_code: {
        ...extensibleEnum(CONNECTION_RESOLUTION_ERROR_CODES, { nullable: true }),
        description:
          "Why a run would be refused on this integration — the same code the run-kickoff 409 carries. `null` when the set binds (`[]` included), for a non-required integration switched off in the space, and when there is no verdict.",
      },
      warning: {
        anyOf: [{ $ref: "#/components/schemas/ConnectionResolutionWarning" }, { type: "null" }],
        description:
          "Why the next run would start without this integration — its launch `warnings[]` item. `null` when the resolver emits no warning for it.",
      },
      resolved_connection_ids: {
        type: "array",
        items: { type: "string" },
        maxItems: MAX_CONNECTIONS_PER_INTEGRATION,
        description:
          "The set the next run binds — empty when it binds none. When a member fails its health check (`needs_reconnection`, `insufficient_scopes`, `excess_scopes`, `auth_serves_no_selected_tool`), the whole set that layer tried to bind; empty on any other error.",
      },
      resolved_missing_scopes: {
        type: "array",
        items: { type: "string" },
        description:
          "Missing scopes on the one connection an `insufficient_scopes` verdict names; empty otherwise.",
      },
      admin_pinned_connection_ids: {
        type: ["array", "null"],
        items: { type: "string" },
        maxItems: MAX_CONNECTIONS_PER_INTEGRATION,
        description: "`null` when no admin pin exists; `[]` when it pins none.",
      },
      member_pinned_connection_ids: {
        type: ["array", "null"],
        items: { type: "string" },
        maxItems: MAX_CONNECTIONS_PER_INTEGRATION,
        description: "`null` when the caller has no member pin; `[]` when it pins none.",
      },
      org_default_connection_ids: {
        type: ["array", "null"],
        items: { type: "string" },
        minItems: 1,
        maxItems: MAX_CONNECTIONS_PER_INTEGRATION,
        description: "`null` when no org default exists; an org default is never empty.",
      },
      org_default_enforced: { type: "boolean" },
      additional_connections_allowed: {
        type: "boolean",
        description:
          "Whether the run's selection — a launch override, else the caller's member pin — is bound on top of the imposed set: true only under an admin pin with `allow_additional_connections`, and no enforced org default for the integration. `false` with nothing imposed (no floor to add to: the selection binds alone) and under a closed one (it is masked, and an override outside the set is `override_outranked`).",
      },
      can_add_connection: {
        type: "boolean",
        description:
          "Whether the caller may create a connection for this integration: holds `integrations:connect`, and member connections are blocked at no level the caller does not lift (`integrations:configure` lifts the space's block, `org-integrations:configure` on a user credential unconfined to spaces the organization's).",
      },
      candidates: {
        type: "array",
        description:
          "Every connection accessible to the caller on an auth serving the agent's selected tools — the list a `must_choose_connection` 409 carries — least privilege first: by `scope_fit`, then fewest missing scopes, least excess beyond the agent's scopes and the auth's manifest `required_scopes`, fewest of those missed, fewest scopes granted, live before dead, then oldest first. An integration with no selection keeps every auth.",
        items: {
          type: "object",
          required: [
            "id",
            "auth_key",
            "account_id",
            "label",
            "owner_user_id",
            "owner_end_user_id",
            "owner_name",
            "scopes_granted",
            "scope",
            "spaceId",
            "shared_here",
            "needs_reconnection",
            "missing_scopes",
            "scope_fit",
            "extra_scopes",
            "refused_broader",
            "is_own",
            "allowed_actions",
          ],
          properties: {
            id: { type: "string", format: "uuid" },
            auth_key: { type: "string" },
            account_id: { type: "string" },
            label: {
              type: "string",
              description:
                "User-given name. Always present — the column is NOT NULL, because a run binding several connections of one integration addresses each by its label.",
            },
            owner_user_id: { type: ["string", "null"] },
            owner_end_user_id: { type: ["string", "null"] },
            owner_name: { type: ["string", "null"] },
            scopes_granted: { type: "array", items: { type: "string" } },
            scope: connectionScopeSchema,
            spaceId: spaceIdSchema,
            shared_here: sharedHereSchema,
            shared_space_ids: sharedSpaceIdsSchema,
            access: connectionAccessPropSchema,
            origin_space_id: originSpaceIdSchema,
            needs_reconnection: { type: "boolean" },
            missing_scopes: { type: "array", items: { type: "string" } },
            scope_fit: {
              type: "string",
              enum: [...CONNECTION_SCOPE_FITS],
              description:
                "The granted scopes against the agent's selection. `exact` — covers it and grants nothing beyond it and the auth's manifest `required_scopes`. `unjudged` — covers it on an auth that is not `oauth2` or declares no `scope_catalog`, so breadth is unknown. `broader` — covers it and grants more (`extra_scopes`). `missing` — does not cover it (`missing_scopes`).",
            },
            extra_scopes: {
              type: "array",
              items: { type: "string" },
              description:
                "On `scope_fit: broader`, the catalog scopes the connection grants beyond the agent's selection and the auth's manifest `required_scopes`, identity scopes aside; empty otherwise.",
            },
            refused_broader: {
              type: "boolean",
              description:
                "True when the integration refuses the connection for its `extra_scopes` (`refuse_broader_connections`): a run bound to it, a schedule's included, is refused (`excess_scopes`).",
            },
            is_own: { type: "boolean" },
            allowed_actions: connectionActionsSchema,
          },
        },
      },
    },
  },
  AgentConnectionReadiness: {
    type: "object",
    description:
      "What stands between this agent and a run, in one call: the connection verdict (mirroring the run-kickoff 409, run semantics) plus the space's own activation switch. `integrations[]` carries every declared integration's management verdict for the Connexions tab.",
    required: ["blocks_run", "errors", "integrations"],
    properties: {
      blocks_run: {
        type: "boolean",
        description:
          "True iff `errors` is non-empty: a launch would be refused for a connection (409), for an agent switched off in the space (404 `agent_not_active_in_space`) or for a missing sandbox backend (409 `sandbox_backend_missing`). `false` does not guarantee a launch: its other checks are not made here.",
      },
      errors: {
        type: "array",
        description:
          'What blocks the run. The integration portion of the 409 envelope (same `field: integrations.<id>` shape as ProblemDetail.errors), plus, FIRST when it applies, `{ field: "agent", code: "agent_not_active" }` — the space has switched the agent off, so the run doors answer `404 agent_not_active_in_space` while this read answers 200 and says why. The remedy is `POST /api/spaces/{id}/packages`. Last, `{ field: "sandbox", code: "sandbox_backend_missing" }` when the run would carry a local integration (bound, or needing no connection, and active here) and this instance has no sandbox backend: the launch answers `409 sandbox_backend_missing` once its connections resolve. Shares the single ResolutionFieldError component so the shape can\'t drift from the 409 error items.',
        items: {
          allOf: [
            { $ref: "#/components/schemas/ResolutionFieldError" },
            {
              type: "object",
              properties: {
                code: extensibleEnum(READINESS_ERROR_CODES),
              },
            },
          ],
        },
      },
      integrations: {
        type: "array",
        items: {
          type: "object",
          required: [
            "integration_package_id",
            "required",
            "run_blocking",
            "inert",
            "connection_required",
            "resolution",
          ],
          properties: {
            integration_package_id: { type: "string" },
            required: {
              type: "boolean",
              description: AGENT_INTEGRATION_REQUIRED,
            },
            run_blocking: {
              type: "boolean",
              description:
                "True iff this integration is one of the run-blocking `errors` — not one the run starts without (`resolution.warning`).",
            },
            inert: {
              type: "boolean",
              description:
                "True iff the agent declares this integration with nothing a run would start (inert): a run resolves no connection for it, whatever `resolution` reports for the picker.",
            },
            connection_required: {
              type: "boolean",
              description:
                'False for an integration declaring no auths (AFPS §7.2): it binds no connection, a run reaches its server without one, and `required` asks nothing of it. True for every other one, including one whose connection is optional (`_meta["dev.appstrate/connection"].requirement` `optional`): it binds connections like any other.',
            },
            resolution: { $ref: "#/components/schemas/IntegrationAgentResolution" },
          },
        },
      },
    },
  },
  // A block to run on the target.
  HandoffCommandStep: {
    type: "object",
    required: ["kind", "id", "label", "shell"],
    properties: {
      kind: { type: "string", enum: ["command"] },
      id: {
        type: "string",
        description:
          "Stable identifier a client can key a translation on; `label`/`note` are the English default.",
      },
      label: { type: "string" },
      shell: {
        type: "string",
        description: "Shell to run on the target. The platform never runs it.",
      },
      note: { type: "string" },
      deferred: {
        type: "boolean",
        description:
          "Due when the connection is deleted, not now. Only on `submitIntegrationConnect`; `getMyConnectionHandoff` omits it.",
      },
    },
  },
  // A value to read or compare — a fingerprint, an identifier.
  HandoffValueStep: {
    type: "object",
    required: ["kind", "id", "label", "value"],
    properties: {
      kind: { type: "string", enum: ["value"] },
      id: {
        type: "string",
        description:
          "Stable identifier a client can key a translation on; `label`/`note` are the English default.",
      },
      label: { type: "string" },
      value: { type: "string" },
      note: { type: "string" },
    },
  },
  // One step a user runs or checks on their own machine for a minted credential.
  HandoffStep: {
    oneOf: [
      { $ref: "#/components/schemas/HandoffCommandStep" },
      { $ref: "#/components/schemas/HandoffValueStep" },
    ],
    discriminator: {
      propertyName: "kind",
      mapping: {
        command: "#/components/schemas/HandoffCommandStep",
        value: "#/components/schemas/HandoffValueStep",
      },
    },
  },

  IntegrationPin: {
    type: "object",
    required: [
      "agent_package_id",
      "integration_package_id",
      "connection_ids",
      "allow_additional_connections",
      "agent_active",
      "level",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      agent_package_id: { type: "string" },
      integration_package_id: { type: "string" },
      connection_ids: {
        ...connectionIdSetJsonSchema,
        description:
          "The whole pinned set, in the order it was written — `[]` pins none. A write replaces it. On an admin pin, the floor every run of the agent binds; on a member pin, the member's selection.",
      },
      allow_additional_connections: {
        type: "boolean",
        description:
          "Admin pin: whether the run's selection (a launch override, else the member's pin) is bound on top of the pinned set; closed, nothing adds to it. An enforced org default for the integration keeps it closed whatever this says, and the two writes refuse each other (409 `connection_additions_conflict`). Never true over `[]`, and always false on a member pin.",
      },
      agent_active: {
        type: "boolean",
        description:
          "Whether the pin's agent is active in this space — placed here and switched on, or on by the deployment's default. A pin of an inactive agent still stands and names its connections, but the agent runs nowhere here. Always true on a write's response: a pin is written only for an active agent.",
      },
      level: {
        type: "string",
        enum: ["space", "organization"],
        description:
          "Where the pin is stored: `space`, the space's own row (always on a write's response); `organization`, the organization's pin a team space inherits while it holds no admin pin of its own for the agent.",
      },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  IntegrationScopeSet: {
    type: "object",
    required: [
      "id",
      "auth_key",
      "name",
      "description",
      "scopes",
      "unknown_scopes",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      id: { type: "string", format: "uuid" },
      auth_key: { type: "string" },
      name: { type: "string", minLength: 1, maxLength: 80 },
      description: { type: ["string", "null"], maxLength: 300 },
      scopes: {
        type: "array",
        items: { type: "string" },
        description:
          "The scopes the set suggests at connect time, in the order written. A suggestion, never a ceiling.",
      },
      unknown_scopes: {
        type: "array",
        items: { type: "string" },
        description:
          "The subset of `scopes` the auth's current `scope_catalog` no longer lists, computed at read time. Such a set stays readable; a write must name catalog scopes only.",
      },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  ConnectionRequestCandidate: {
    type: "object",
    description: "A member a connection request can be addressed to.",
    required: ["userId", "name", "email"],
    properties: {
      userId: { type: "string" },
      name: { type: "string" },
      email: { type: "string" },
    },
  },
  ConnectionRequest: {
    type: "object",
    description:
      "A governor's request that members connect an integration auth with a scope set. It references the set: editing the set changes what the request expects, deleting it deletes the request. A recipient's `status` is derived when read from their own connections reachable in the space.",
    required: [
      "id",
      "integration_package_id",
      "auth_key",
      "scope_set",
      "message",
      "created_by_name",
      "createdAt",
      "recipients",
    ],
    properties: {
      id: { type: "string", format: "uuid" },
      integration_package_id: { type: "string", description: "The integration (`@scope/name`)." },
      auth_key: { type: "string" },
      scope_set: {
        type: "object",
        required: ["id", "name"],
        properties: { id: { type: "string", format: "uuid" }, name: { type: "string" } },
      },
      message: { type: ["string", "null"], maxLength: 500 },
      created_by_name: {
        type: ["string", "null"],
        description: "Null once the requester's account is gone.",
      },
      createdAt: { type: "string", format: "date-time" },
      recipients: {
        type: "array",
        items: {
          type: "object",
          required: ["userId", "name", "email", "status", "declined_at", "fulfilled_at"],
          properties: {
            userId: { type: "string" },
            name: { type: "string" },
            email: { type: "string" },
            status: {
              type: "string",
              enum: ["pending", "fulfilled", "declined", "unavailable"],
              description:
                "`fulfilled` once `fulfilled_at` is stored, i.e. once one of their healthy connections of this integration auth, reachable in the space, covered the auth's `required_scopes` and the set's scopes the catalog still lists (even after a decline; a scope set edit judges it again); else `declined` once the recipient declined; else `unavailable` when they can no longer connect in the space (they no longer hold `integrations:connect` there); else `pending`.",
            },
            declined_at: { type: ["string", "null"], format: "date-time" },
            fulfilled_at: {
              type: ["string", "null"],
              format: "date-time",
              description:
                "When a connection of the recipient covered the request; null until then.",
            },
          },
        },
      },
    },
  },
  SpaceSweepResult: {
    type: "object",
    required: ["object", "spaceId", "rehomed_packages", "deleted_packages"],
    properties: {
      object: { type: "string", enum: ["space_sweep"] },
      spaceId: { type: "string", description: "The personal space that was swept and deleted" },
      rehomed_packages: {
        type: "integer",
        description:
          "Packages this space homed that another space has placed: re-homed to the organization's default space rather than deleted",
      },
      deleted_packages: {
        type: "integer",
        description: "Packages this space homed that no other space had placed: deleted",
      },
    },
  },
  SpaceObject: {
    type: "object",
    required: [
      "id",
      "object",
      "orgId",
      "name",
      "icon",
      "color",
      "isDefault",
      "settings",
      "visibility",
      "default_role",
      "credential_proxy_open",
      "personal",
      "access",
      "role",
      "permissions",
      "shows_studio",
      "created_by",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      id: { type: "string", pattern: SPACE_ID_RE.source, description: "Space ID (spc_ prefix)" },
      object: { type: "string", enum: ["space"], description: "Object type" },
      orgId: { type: "string", description: "Organization ID" },
      name: { type: "string", description: "Human-readable space name" },
      ...APPEARANCE_PROPERTIES,
      isDefault: { type: "boolean", description: "Whether this is the default space" },
      settings: {
        type: "object",
        properties: {
          allowedRedirectDomains: {
            type: "array",
            items: { type: "string" },
            description: "Domains allowed for OAuth redirect callbacks",
          },
        },
      },
      visibility: {
        type: "string",
        enum: [...SPACE_VISIBILITIES],
        description:
          "Who reaches the space without an explicit membership row: `open` (every org member), `closed` (listed, not enterable), `private` (not listed).",
      },
      default_role: {
        type: "string",
        enum: [...SPACE_ROLE_PRESETS],
        description: "Preset the implicit members of an `open` space hold",
      },
      credential_proxy_open: {
        type: "boolean",
        description: CREDENTIAL_PROXY_OPEN_DESCRIPTION,
      },
      personal: {
        type: "boolean",
        description:
          "Whether this space is one member's personal space. Only its owner reaches it: organization owners and admins do not. It takes no other members, is always `private`, and none of its fields can be changed (`409 personal_space_immutable`). The response does not name its owner.",
      },
      orphaned_at: {
        type: ["string", "null"],
        format: "date-time",
        description:
          "When the owner of this personal space stopped being a member of the organization; null while they are one. Present only for organization owners and admins, the only callers an orphaned personal space is listed to — they may convert it to a team space or sweep it immediately. Absent on every other projection.",
      },
      access: {
        type: "string",
        enum: ["member", "none"],
        description: "Whether the caller may enter this space",
      },
      role: {
        oneOf: [{ type: "null" }, ...SPACE_ROLE_NAMED_REFERENCE_ONE_OF],
        description: "The caller's role in this space, or null when they have none",
      },
      permissions: {
        type: "array",
        items: { type: "string" },
        description: "The caller's effective permission set in this space, ceiling applied",
      },
      shows_studio: {
        type: "boolean",
        description:
          "Whether the caller's role in this space shows the Studio's screens in the interface (`false` when they have no role). A display attribute of the role, not a permission and not a boundary: the REST API and an MCP client answer the role's permissions either way.",
      },
      created_by: {
        type: ["string", "null"],
        description: "ID of the user who created the space",
      },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },

  SpaceMemberObject: {
    type: "object",
    required: ["object", "userId", "name", "email", "org_role", "source", "role", "createdAt"],
    properties: {
      object: { type: "string", enum: ["space_member"] },
      userId: { type: "string" },
      name: { type: ["string", "null"] },
      email: { type: ["string", "null"] },
      org_role: { type: "string", enum: ORG_ROLES },
      source: {
        type: "string",
        enum: ["explicit", "org_role", "open_space"],
        description:
          "How the principal reaches the space: an explicit row, their org role (owner/admin), or the open space's default.",
      },
      role: {
        oneOf: [{ type: "null" }, ...SPACE_ROLE_NAMED_REFERENCE_ONE_OF],
      },
      createdAt: {
        type: ["string", "null"],
        format: "date-time",
        description: "When the explicit row was written; null for an implicit member",
      },
    },
  },

  SpaceMemberAssignment: {
    type: "object",
    required: ["object", "userId"],
    properties: {
      object: { type: "string", enum: ["space_member"] },
      userId: { type: "string" },
      preset_role: { type: "string", enum: [...SPACE_ROLE_PRESETS] },
      custom_role_id: { type: "string", pattern: SPACE_ROLE_ID_PATTERN },
    },
  },

  RoleObject: {
    type: "object",
    required: [
      "object",
      "kind",
      "id",
      "key",
      "name",
      "description",
      "permissions",
      "shows_studio",
      "unavailable_permissions",
      "createdAt",
      "updatedAt",
    ],
    description:
      "A space role: one of the platform presets (read-only, `id: null`) or an organization-defined bundle.",
    properties: {
      object: { type: "string", enum: ["role"] },
      kind: { type: "string", enum: ["preset", "custom"] },
      id: {
        type: ["string", "null"],
        description: "`srl_` id for a custom bundle; null for a preset, which has no row.",
      },
      key: { type: "string" },
      name: { type: "string" },
      description: { type: ["string", "null"] },
      permissions: {
        type: "array",
        items: { type: "string" },
        description:
          "Space-level permission strings the role grants on this deployment, sorted. " +
          "A custom bundle is projected through the same vocabulary enforcement uses, so " +
          "this array is always one a `PATCH` accepts back.",
      },
      shows_studio: {
        type: "boolean",
        description:
          "Whether holders of the role see the Studio's screens in the interface. A display " +
          "attribute, not a permission and not a boundary: the REST API and an MCP client answer " +
          "the role's permissions either way. Always `true` for a preset.",
      },
      unavailable_permissions: {
        type: "array",
        items: { type: "string" },
        description:
          "Entries stored on the bundle that this deployment cannot name — their module is " +
          "no longer loaded — sorted. They grant nothing and are never part of `permissions`; " +
          "sending a `permissions` array without them is what drops them from the row. " +
          "Always empty for a preset.",
      },
      createdAt: { type: ["string", "null"], format: "date-time" },
      updatedAt: { type: ["string", "null"], format: "date-time" },
    },
  },

  RoleVocabularyGroup: {
    type: "object",
    required: ["resource", "permissions"],
    description: "Space-level permissions of one resource, with their delegation facts.",
    properties: {
      resource: { type: "string" },
      permissions: {
        type: "array",
        items: {
          type: "object",
          required: ["permission", "action", "api_key_grantable", "requires_one_of"],
          properties: {
            permission: { type: "string" },
            action: { type: "string" },
            api_key_grantable: {
              type: "boolean",
              description: "Can also be carried by an API key.",
            },
            requires_one_of: {
              type: "array",
              items: { type: "string" },
              description:
                "The reads a role holding this permission must also hold, any one of them sufficing; " +
                "the first is the canonical one to add. Usually the resource's own `read`, not always " +
                "(`agents:run` needs a runs read). Empty when the permission needs none. " +
                "The authority on the rule: a create or update breaking it is a 400.",
            },
          },
        },
      },
    },
  },

  SpaceMemberRemoval: {
    type: "object",
    required: ["access_after"],
    properties: {
      access_after: {
        type: "string",
        enum: ["implicit", "none"],
        description:
          "Whether the removed member keeps implicit access (open space) or loses the space entirely.",
      },
    },
  },
  EndUserObject: {
    type: "object",
    // Every field is always serialized (toEndUserResponse in services/end-users.ts);
    // nullable fields are required-but-null on the wire, not omitted.
    required: [
      "id",
      "object",
      "spaceId",
      "name",
      "email",
      "externalId",
      "metadata",
      "createdAt",
      "updatedAt",
    ],
    properties: {
      id: { type: "string", description: "End-user ID (eu_ prefix)" },
      object: { type: "string", enum: ["end_user"], description: "Object type" },
      spaceId: { type: "string", description: "ID of the parent space" },
      name: { type: ["string", "null"], description: "Display name" },
      email: { type: ["string", "null"], format: "email", description: "Email address" },
      externalId: { type: ["string", "null"], description: "External system identifier" },
      metadata: {
        type: ["object", "null"],
        additionalProperties: true,
        description: "Arbitrary key-value metadata",
      },
      createdAt: { type: "string", format: "date-time" },
      updatedAt: { type: "string", format: "date-time" },
    },
  },
  ...manifestSchemas,
  FileConstraintsMap: {
    type: "object",
    description:
      "Upload constraints for file fields, keyed by property name. " +
      "Lives at the AFPS wrapper level (outside the JSON Schema).",
    additionalProperties: {
      type: "object",
      properties: {
        accept: {
          type: "string",
          description: "Comma-separated accepted file extensions (e.g. .pdf,.docx)",
        },
        max_size: {
          type: "number",
          description: "Maximum file size in bytes",
        },
      },
    },
  },
  UIHintsMap: {
    type: "object",
    description:
      "UI rendering hints for schema fields, keyed by property name. " +
      "Lives at the AFPS wrapper level (outside the JSON Schema).",
    additionalProperties: {
      type: "object",
      properties: {
        placeholder: {
          type: "string",
          description: "Hint text shown before the user provides a value",
        },
      },
    },
  },
  LibraryPackageList: {
    type: "array",
    description:
      "Packages of a single type visible to the org. Each entry carries its " +
      "`placements`: one entry per space the package is placed in and the caller reads, saying WHY it " +
      "is there (`via`) and whether that space runs it (`state`).",
    items: {
      type: "object",
      required: [
        "id",
        "type",
        "source",
        "name",
        "description",
        "icon",
        "source_kind",
        "message",
        "home_space_id",
        "home_writable",
        "home_deletable",
        "access",
        "allowed_actions",
        "active_by_default",
        "used_by_agents",
        "is_assistant",
        "placements",
        "activation",
      ],
      properties: {
        id: { type: "string", description: "Package id (`@scope/name`)." },
        type: { type: "string", enum: [...packageTypeValues] },
        source: {
          type: "string",
          description:
            "Package origin (`local` for org-owned packages, `system` for built-in system packages).",
        },
        name: {
          type: "string",
          description:
            "Display name from the package draft manifest (`manifest.display_name`); falls back to the package id.",
        },
        description: {
          type: "string",
          description:
            "Description from the package draft manifest; empty string when not provided.",
        },
        icon: {
          type: ["string", "null"],
          description:
            "An integration's logo: its draft manifest `icon`, read as written (an Iconify id or an image URL, as the integration index rows carry it), `null` when it declares none. Always `null` for an agent or a skill: an agent's identity (icon and colour) is the agent index's, a skill is drawn by its type.",
        },
        source_kind: {
          type: ["string", "null"],
          enum: ["local", "remote", "none", null],
          description:
            "An integration's draft manifest `source.kind`, as its index row carries it (`IntegrationIndexItem.source_kind`): `local`, `remote`, or `none`. Always `null` for an agent or a skill.",
        },
        message: {
          ...AGENT_MESSAGE,
          description:
            "The message an agent takes, as its index row carries it (`AgentListItem.message`): `null` when it takes none. Always `null` for a skill or an integration.",
        },
        ...LIBRARY_HOME_PROPERTIES,
        access: {
          $ref: "#/components/schemas/ReachAccess",
          description:
            "The package's whole access, as `PUT /api/packages/{scope}/{name}/access` takes it. Its team axis is the offer to the organization (`all_team_spaces` false: no offer); an offer PLACES and ACTIVATES the package in every team space it reaches that holds no `space_packages` row of its own (a row always wins; `enabled = false` keeps it off). `space_ids` are the team spaces it is placed in one by one outside its home, those that route lets the caller name (a credential bound to a set of spaces names its whole set); always empty for a system package.",
        },
        allowed_actions: {
          ...PACKAGE_ACCESS_ACTIONS,
          description:
            "What THIS caller may change through `PUT /api/packages/{scope}/{name}/access`. `set_axis`: the offer's team axis (`all_team_spaces`), for an owner or admin user credential unconfined to spaces whose scope ceiling leaves the type's `share`, and for a package homed in a space the type's `share` permission in that home; turning it on also requires a published version for a homed package, which this verdict does not judge once an offer exists (with an offer and nothing published, only a narrowing passes, a widening is `409 package_has_no_version`). `choose_spaces`: the team spaces chosen one by one (`space_ids`), for a holder of the type's `share` permission in the home. The route stays the authority; this is its verdict served in advance.",
        },
        active_by_default: {
          type: "boolean",
          description:
            "Active in every space by the deployment's default alone (a system-source package the deployment switches on: an agent or a skill it ships, or an integration bound to the runtime): an offer would change nothing, so `PUT …/access` refuses to turn an axis on (400) while an existing offer can still be turned off.",
        },
        used_by_agents: {
          type: "integer",
          minimum: 0,
          description:
            "How many distinct agents of the organization declare this package as a dependency (an agent naming it in several dependency maps counts once, never itself), counted over every space whatever the caller reads — the count an index row carries (`used_by_agents`). While any package declares it, its deletion is refused (`409 in_use`).",
        },
        is_assistant: {
          type: "boolean",
          description:
            "The caller's own assistant: nobody else is listed one. It is neither shared, offered nor given to another owner, so `allowed_actions` is empty, and the dashboard's catalog leaves it out.",
        },
        activation: {
          type: "array",
          description:
            "What the caller may do to this package in each space the listing names (`spaces`): switch it on (`activate`, `POST /api/spaces/{id}/packages`) or off (`deactivate`, `DELETE …/packages/{scope}/{name}`). `allowed`; `not_shareable` — it is not placed there and the caller may not place it: its home grants them no `<type>:share`, which the activation needs to create the placement, or it is their assistant; `forbidden` — the type's `activate`/`deactivate` permission is missing in that space (the owner of a personal space needs none); `runtime_bound` — `deactivate` only: a system integration serving the run's own tools stays active in every space, whatever the role. The routes stay the authority; this is their verdict served in advance.",
          items: {
            type: "object",
            required: ["spaceId", "activate", "deactivate"],
            properties: {
              spaceId: { type: "string" },
              activate: {
                type: "string",
                enum: ["allowed", "not_shareable", "forbidden"],
              },
              deactivate: {
                type: "string",
                enum: ["allowed", "not_shareable", "forbidden", "runtime_bound"],
              },
            },
          },
        },
        placements: {
          type: "array",
          description:
            "Where this package is PLACED, restricted to spaces the caller reads this type in. Empty when the " +
            "package is placed nowhere the caller can see — which the space form still lists when the caller " +
            "could place it there in one click (a package whose home grants them `<type>:share`).",
          items: { $ref: "#/components/schemas/PackagePlacement" },
        },
      },
    },
  },
  PackageAvailability: {
    type: "object",
    description:
      "What the library says about one package in the current space: the placement of that space (`PackagePlacement` without `space_id`) and the package's offer fields. A projection of `GET /api/spaces/{id}/library`, never a second computation, carried by the detail of every package type (`getIntegration`, `getAgentPackage`, `getSkill`, `getIntegrationPackage`).",
    required: ["via", "state", "shared_by", "access", "allowed_actions", "active_by_default"],
    properties: {
      ...PACKAGE_PLACEMENT_STATE_PROPERTIES,
      access: {
        $ref: "#/components/schemas/ReachAccess",
        description: "The package's whole access (`access` of the library entry).",
      },
      allowed_actions: {
        ...PACKAGE_ACCESS_ACTIONS,
        description:
          "What THIS caller may change through `PUT …/access` (`allowed_actions` of the library entry).",
      },
      active_by_default: {
        type: "boolean",
        description:
          "Active in every space by the deployment's default (`active_by_default` of the library entry).",
      },
    },
  },
  PackagePlacement: {
    type: "object",
    description:
      "One (package, space) cell of the library map: why the package reaches that space, and whether the space runs it.",
    required: ["space_id", "via", "state", "shared_by"],
    properties: {
      space_id: {
        type: "string",
        description: "Space id (`spc_…`) — always one the caller reads.",
      },
      ...PACKAGE_PLACEMENT_STATE_PROPERTIES,
    },
  },
  PackageShare: {
    type: "object",
    description:
      "One entry of a package's AUDIENCE: a space the package is placed in outside its home — its `space_packages` row there. The placement grants READ; whether the space RUNS the package is the row's `enabled`.",
    required: ["object", "spaceId", "space_name", "shared_by", "enabled", "createdAt"],
    properties: {
      object: { type: "string", enum: ["package_share"] },
      spaceId: {
        type: "string",
        description: "The team space (`spc_…`) the package is placed in.",
      },
      space_name: { type: "string", description: "That space's name." },
      shared_by: {
        type: ["object", "null"],
        description:
          "Who placed it there. `null` once that account is gone, once they have left this organization, and on a row a home move left behind.",
        required: ["user_id", "name"],
        properties: {
          user_id: { type: "string" },
          name: { type: "string" },
        },
      },
      enabled: {
        type: "boolean",
        description:
          "Whether the package is switched on in the target space (`space_packages.enabled`). A placement lands on when the sharer may activate in the target, and off otherwise, for the target's members to switch on.",
      },
      createdAt: {
        type: "string",
        format: "date-time",
        description: "When the placement row was created (`space_packages.installed_at`).",
      },
    },
  },
  ReachAccess: REACH_ACCESS,
  ConnectionAudience: {
    type: "object",
    description:
      "Who a connection reaches, for its owner: each team space the owner may share it into or already shares it into (and, when the owner may turn `all_team_spaces` on, every team space its minting OAuth client reaches), with how many people reach it besides the owner. A space names, in that space alone, the people `GET /api/spaces/{id}/members` would show the owner there (`space-members:read` for an explicit member, `members:read` on top for an implicit one): nothing ties a person of one space to a person of another, so a total over several spaces is exact only when every person is named or one space is reached. Spaces the credential may not name are left out.",
    required: ["object", "spaces"],
    properties: {
      object: { type: "string", enum: ["connection_audience"] },
      spaces: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "open", "member_count", "people"],
          properties: {
            id: { type: "string", description: "The team space (`spc_…`)." },
            open: {
              type: "boolean",
              description:
                "Every member of the organization reaches the space (`visibility: open`), present and future.",
            },
            member_count: {
              type: "integer",
              description:
                "How many people reach the space besides the owner today; an open space counts every member of the organization.",
            },
            people: {
              type: "array",
              description: "Those of them the owner may see in this space.",
              items: {
                type: "object",
                required: ["id", "name"],
                properties: {
                  id: { type: "string", description: "The user id." },
                  name: { type: "string", description: "Name, else e-mail." },
                },
              },
            },
          },
        },
      },
    },
  },
  PackageAccess: {
    ...REACH_ACCESS,
    description:
      "The access of a package to its organization as it stands after `PUT …/access`: the `ReachAccess` fields and the activation `warnings`.",
    required: [...REACH_ACCESS.required, "warnings"],
    properties: {
      ...REACH_ACCESS.properties,
      warnings: activationWarningsSchema.properties.warnings,
    },
  },
  PackageHome: {
    type: "object",
    description:
      "Where a package lives and where this caller reads it from, resolved across EVERY space the caller reaches rather than the one in `X-Space-Id` — the answer a client holding only a package id needs to know which space to address.",
    required: [
      "id",
      "type",
      "home_space_id",
      "home_writable",
      "home_deletable",
      "home_shareable",
      "read_space_ids",
    ],
    properties: {
      id: { type: "string", description: "Package id (`@scope/name`)." },
      type: { type: "string", enum: [...packageTypeValues] },
      ...PACKAGE_HOME_PROPERTIES,
      read_space_ids: {
        type: "array",
        items: { type: "string" },
        description:
          "Spaces (`spc_…`) where this caller holds the package type's read AND the placement grants it — the home, or a space holding a `space_packages` row for it; every reachable space holding that read for a system package. The home comes first when it is one of them, the rest sorted by id. Never empty: a package readable from nowhere is a 404.",
      },
    },
  },
  ...assistantSchemas,
  ...responseSchemas,
  ...sseEventSchemas,
} as const;

const {
  inline_manifest: _inlineManifest,
  inline_prompt: _inlinePrompt,
  final_message: _finalMessage,
  can_reply: _canReply,
  can_message: _canMessage,
  agent_conversation_id: _agentConversationId,
  question: _question,
  ...runListRowProperties
} = schemas.Run.properties;
/** A run list row: `Run` without its detail-only fields, only `id` guaranteed (`?fields=`). */
export const runListRowSchema = {
  ...schemas.Run,
  required: ["id"],
  properties: runListRowProperties,
} as const;
