// SPDX-License-Identifier: Apache-2.0

import type { Context } from "hono";
import type { AgentManifest, AppEnv } from "../types/index.ts";
import type { AgentDetail } from "@appstrate/shared-types";
import { getPackage, resolveDeclaredSkills } from "../services/package-catalog.ts";
import {
  resolveAgentRunVersion,
  VERSION_SELECTOR_DRAFT,
} from "../services/agent-version-resolver.ts";
import { getOrgItem } from "../services/package-items/crud.ts";
import { CONFIG_BY_TYPE } from "../services/package-items/config.ts";
import {
  getVersionCount,
  getLatestVersionCreatedAt,
  computeHasUnpublishedChanges,
} from "../services/package-versions.ts";
import { agentMessageSpaces } from "../services/agent-message-spaces.ts";
import { getLastRun, getRunningRunsForPackage } from "../services/state/runs.ts";
import { isPackageActiveHere } from "../services/space-packages.ts";
import {
  emptySettingLevels,
  inputInForce,
  readSettingLevels,
} from "../services/package-settings.ts";
import { resolveRunTimeout } from "../services/run-limits.ts";
import { readAgentMessage } from "@appstrate/core/agent-message";
import { isToolsWildcard, parseManifestIntegrations } from "@appstrate/core/dependencies";
import { withoutLockedFields } from "@appstrate/core/input-resolution";
import { parseScopedName } from "@appstrate/core/naming";
import { getItemId, sendPackageDetail, type PackageDetail } from "./packages.ts";
import { notFound } from "../lib/errors.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { readAgentAppearance, readAgentMessageField } from "@appstrate/core/validation";
import {
  agentReadIsSummary,
  draftNotWritable,
  defaultDefinitionSelector,
  homeWireForCaller,
  homeWritableForPackages,
  packageAccessSpaces,
  packageDetailSpaces,
  type PackageReach,
} from "../lib/package-access.ts";
import { isDashboardSession } from "../middleware/require-dashboard-session.ts";
import { runVisibilityFilter } from "../lib/run-visibility.ts";
import { detailAvailability } from "../services/package-library.ts";
import { isPackageReadableInSpace } from "../services/package-placement.ts";

/**
 * The agent's dependency groups, split by who is entitled to them.
 *
 * `integrations` — which SaaS the agent talks to — answers EVERY caller. A
 * runner holds `integrations:read`/`connect`/`disconnect` precisely so it can
 * hook its own accounts up to the agents it launches, and the run preflight
 * already names the missing ids back to it (`connection_missing`). `skills` is
 * the composition — what the agent is built FROM — so a
 * summary read omits it, and with it the skills catalog lookup, a scope an
 * `agents:run`-only caller does not hold. An omitted group is absent, never an
 * empty array: `skills: []` would say the agent declares none, which is false.
 *
 * Both skill branches project off the EFFECTIVE manifest, never off the package
 * object, but they expose different sets: a versioned detail lists every
 * DECLARED skill (bare id + range, straight from the manifest — no catalog
 * read) so the dependency-override UI can offer a pin for one that is missing,
 * while the draft detail lists only skills the org catalog resolves, enriched
 * with display metadata. `use-agent-readiness.ts` mirrors the server's
 * missing-skill check against the draft array, so widening it here would
 * silently stop the client flagging a missing skill. Unifying the two — one
 * array of declared skills carrying `resolved` — is a wire change, tracked
 * separately.
 *
 * Every skill carries `home_writable`: the launch form offers "run this
 * dependency's draft" per skill, and the run route refuses that draft to
 * whoever cannot write THAT skill. Without the flag the option is a button that
 * 403s. One catalogue read for the whole list, never one per row.
 */
async function buildDependencyGroups(
  m: AgentManifest,
  orgId: string,
  opts: {
    versioned: boolean;
    summaryOnly: boolean;
    c: Context<AppEnv>;
    accessible: Awaited<ReturnType<typeof packageAccessSpaces>>;
    /** WHERE the declared skills are judged from — this agent's own home (RBAC spec §6.9). */
    declaredBy: { packageId: string; spaceId: string };
  },
): Promise<AgentDetail["dependencies"]> {
  const integrations = parseManifestIntegrations(m as Record<string, unknown>).map((e) => ({
    id: e.id,
    version: e.version,
    // AFPS §4.4 wildcard — preserve the `"*"` literal verbatim instead
    // of spreading the string into `["*"]`.
    ...(e.tools !== undefined ? { tools: isToolsWildcard(e.tools) ? e.tools : [...e.tools] } : {}),
    ...(e.scopes !== undefined ? { scopes: [...e.scopes] } : {}),
    ...(e.auth_key !== undefined ? { auth_key: e.auth_key } : {}),
    ...(e.required !== undefined ? { required: e.required } : {}),
    ...(e.api_access !== undefined ? { api_access: e.api_access } : {}),
  }));

  if (opts.summaryOnly) return { integrations };

  const declaredSkills = opts.versioned
    ? Object.entries(
        (m as { dependencies?: { skills?: Record<string, string> } }).dependencies?.skills ?? {},
      ).map(([id, version]) => ({ id, ...(version ? { version } : {}) }))
    : (await resolveDeclaredSkills(m, orgId, opts.declaredBy))
        .filter((s) => s.resolved)
        .map((s) => ({
          id: s.id,
          ...(s.version ? { version: s.version } : {}),
          ...(s.name ? { name: s.name } : {}),
          ...(s.description ? { description: s.description } : {}),
        }));
  const skillWritable = await homeWritableForPackages(
    opts.c,
    declaredSkills.map((s) => s.id),
    opts.accessible,
  );
  const skillDeps = declaredSkills.map((s) => ({
    ...s,
    home_writable: skillWritable.get(s.id) ?? false,
  }));
  return {
    skills: skillDeps,
    integrations,
  };
}

/**
 * Build the canonical Agent detail DTO — the exact object the `GET` agent
 * detail endpoint serializes. Extracted so mutating endpoints (create / update /
 * fork / restore) can echo the full resource instead of an id-only stub,
 * reusing the single GET serializer.
 *
 * `reach`: the GET's content read (`requirePackageContentRead`, sight level). A mutation echo
 * passes none: its caller just wrote the agent, so it reads the full content.
 *
 * `placedHere: false`: the agent is not placed in the request's space, which then has no input
 * projection to serve (RBAC spec §6.8); the organization's level is read through its own door.
 * A mutation echo passes none and reads the space's levels.
 *
 * Returns `null` when the agent is not found, so the GET wrapper can map it to a 404 and
 * mutation callers to a 500 (a just-written agent must be re-readable).
 */
export async function buildAgentDetailDto(
  c: Context<AppEnv>,
  opts: { itemId?: string; reach?: PackageReach; version?: string; placedHere?: boolean } = {},
): Promise<PackageDetail | null> {
  const scope = getSpaceScope(c);
  const { orgId, spaceId } = scope;
  const itemId = opts.itemId ?? getItemId(c);
  // Sight without `agents:read` in any placed space (`agents:run`): the caller is handed what the
  // launch form needs and nothing an author would call the agent's content — the same
  // fields a system agent already withholds, plus the composition and the
  // authoring metadata (RBAC spec §3.4). The agent's integrations are not
  // content: a launcher connects them, so they stay.
  const summaryOnly = opts.reach !== undefined && opts.reach.readSpaceIds.length === 0;
  // The stored input is the request space's: its locked values (often credentials) need
  // `agents:read` THERE, whatever the content read found elsewhere.
  const lockedValuesHidden = summaryOnly || agentReadIsSummary(c);

  const [agent, rawItem, versionCount, latestVersionDate, accessible] = await Promise.all([
    getPackage(itemId, orgId),
    getOrgItem(orgId, itemId, CONFIG_BY_TYPE.agent),
    getVersionCount(itemId),
    getLatestVersionCreatedAt(itemId),
    packageAccessSpaces(c),
  ]);

  if (!agent) {
    return null;
  }

  // WHICH definition this page renders (plan decision 5). An explicit
  // `?version=` is honoured — `draft` only for a caller who may write the agent,
  // the same refusal the run route makes from the same predicate. With no
  // selector, `defaultDefinitionSelector` answers: the author's DRAFT, else the
  // latest PUBLISHED version, else — nothing published at all — the draft in
  // read-only, because a readable package whose page 404s is a link the list
  // just promised and cannot honour. Running it still refuses (the launch keeps
  // its `404 no_published_version`), and `definition` below tells the reader
  // which of the two they have so the SPA can say so.
  const explicit = opts.version?.trim();
  // ONE read of the authority, for both halves of the decision: which view is
  // the default, and whether an explicit `draft` is the caller's to ask for.
  const { selector: defaultSel, writable } = await defaultDefinitionSelector(c, agent);
  if (explicit === VERSION_SELECTOR_DRAFT && !writable) throw draftNotWritable(agent.id);
  const versionSel = explicit || defaultSel;
  const effective =
    versionSel === VERSION_SELECTOR_DRAFT ? null : await resolveAgentRunVersion(agent, versionSel);
  // A published SNAPSHOT was substituted — not merely "a selector was named".
  // A system agent ships its definition with the platform and resolves to
  // itself whatever the selector says, so it stays on the draft projection of
  // the dependency groups, which is the one that enriches skills from the
  // catalog.
  const versioned = effective?.overrideVersionLabel !== undefined;
  const m = effective?.agent.manifest ?? agent.manifest;
  const effectivePrompt = effective?.agent.prompt ?? agent.prompt;

  // The wire name for the projection above: `draft` is the working copy,
  // `published` any `package_versions` snapshot (the `latest` one by default,
  // or the one an explicit `?version=` named).
  const definition = versionSel === VERSION_SELECTOR_DRAFT ? "draft" : "published";

  const dependencies = await buildDependencyGroups(m, orgId, {
    versioned,
    summaryOnly,
    c,
    accessible,
    declaredBy: { packageId: agent.id, spaceId },
  });

  const { space: ownSettings, organization: orgSettings } =
    opts.placedHere === false
      ? emptySettingLevels()
      : await readSettingLevels({ orgId, spaceId }, agent.id);
  const { values: storedValues, locked: lockedFields } = ownSettings;
  const inForce = inputInForce(ownSettings, orgSettings);

  // Both are the CALLER's view of the agent's activity: without
  // `runs:read-all` the last run and the in-flight count are the caller's own
  // runs, not a colleague's.
  const visibility = runVisibilityFilter(c);
  const [lastRun, runningCount, active, packageSpaces] = await Promise.all([
    getLastRun(scope, agent.id, visibility),
    getRunningRunsForPackage(scope, agent.id, visibility),
    // The space's switch, answered by the page that carries it. Reading an
    // agent never requires it to be active — this detail is exactly what a
    // caller opens to put a switched-off agent back on — so the verdict travels
    // in the payload instead of turning the read into a 404.
    isPackageActiveHere(scope, agent.id),
    // Every readable placement and the active subset where a launch is possible.
    packageDetailSpaces(orgId, agent.id, "agent", accessible),
  ]);

  const messageSpaces = isDashboardSession(c)
    ? await agentMessageSpaces(
        orgId,
        [{ id: agent.id, spaceIds: packageSpaces.space_ids }],
        accessible,
      )
    : null;

  const parsed = parseScopedName(m.name);
  const launchMessageField = readAgentMessageField(m);
  // The agent's identity and message field are its draft's for every reader, as the index names it (`getPackageIcon`);
  // everything else below is projected from `m`, the definition this page renders.
  const appearance = readAgentAppearance(agent.manifest as Record<string, unknown>);

  const hasUnarchivedChanges = computeHasUnpublishedChanges(
    agent.source,
    versionCount,
    rawItem?.updatedAt ? new Date(rawItem.updatedAt) : null,
    latestVersionDate,
  );

  const authoring = agent.source !== "system" && rawItem !== null && !summaryOnly;
  const body = {
    id: agent.id,
    ...appearance,
    message_field: readAgentMessageField(agent.manifest),
    display_name: agent.manifest.display_name,
    description: m.description,
    source: agent.source,
    // Canonical scope format includes the `@` sigil — same format the
    // `{scope}` path params accept.
    scope: parsed ? `@${parsed.scope}` : null,
    version: m.version ?? null,
    // WHICH of the two definitions the fields above were projected from — the
    // author's working copy or a published snapshot. Emitted unconditionally
    // and for every caller: `home_writable` alone cannot answer it, because a
    // reader with no authority also lands on the draft when the agent has
    // never been published, and that is precisely the pair the SPA renders as
    // "never published — you are seeing the author's work in progress" with
    // Launch disabled.
    definition,
    dependencies,
    message: readAgentMessage(m),
    // The agent's ONE parameter schema, plus the per-space layers the
    // launch form needs: `values` are the editor's stored defaults and
    // `locked_fields` the fields it froze (not asked at launch, not
    // overridable). The three members are always present — a manifest with no
    // `input` section can still carry stored values from an earlier manifest.
    //
    // A caller without `agents:read` in this space gets the locks but not the values behind them: a locked
    // field is one the launcher never supplies (the run refuses it with 400
    // `locked_input_field`), so its stored value — the editor's, often a
    // credential or an account id — has no place in a launch payload. The
    // NAMES stay: they are what tells the form to render the field as imposed
    // instead of asking for it.
    input: {
      ...(m.input ?? { schema: { type: "object", properties: {} } }),
      ...(launchMessageField !== null ? { message_field: launchMessageField } : {}),
      values: lockedValuesHidden ? withoutLockedFields(storedValues, lockedFields) : storedValues,
      locked_fields: lockedFields,
      // The organization's values, which a field the space leaves unset inherits at launch.
      organization: {
        values: lockedValuesHidden
          ? withoutLockedFields(orgSettings.values, lockedFields)
          : orgSettings.values,
      },
      // What a launch starts from: per field the space's value, else the organization's, with the level each comes from.
      in_force: {
        values: lockedValuesHidden
          ? withoutLockedFields(inForce.values, lockedFields)
          : inForce.values,
        sources: inForce.sources,
      },
    },
    ...(m.output ? { output: m.output } : {}),
    running_runs: runningCount,
    last_run: lastRun
      ? {
          id: lastRun.id,
          status: lastRun.status,
          answered: lastRun.answered,
          started_at: lastRun.startedAt,
          duration: lastRun.duration,
        }
      : null,
    // What a run actually gets: the EFFECTIVE manifest's `timeout` clamped to
    // `PLATFORM_RUN_LIMITS.timeout_ceiling_seconds` (or the platform default
    // when none is declared). Emitted UNCONDITIONALLY — the declared value is
    // only visible through `manifest`, which the branch below withholds from
    // system agents, so making this field conditional too would leave a system
    // agent's cap undiscoverable from the API.
    effective_timeout_seconds: resolveRunTimeout(m.timeout).effectiveSeconds,
    // Whether this SPACE runs the agent — the same rule `GET /api/agents`
    // answers per row, emitted here so a loaded detail page never has to read a
    // second endpoint to learn it. Unconditional, including on a summary read:
    // a launcher needs it most.
    active,
    ...packageSpaces,
    ...(messageSpaces ? { message_space_ids: messageSpaces.get(agent.id) ?? [] } : {}),
    // Which space's `agents:write` governs this agent, and whether THIS caller
    // holds it (`homeWireForCaller`, RBAC spec §6.9). Both emitted
    // UNCONDITIONALLY, for the same reason as the timeout above: a summary read
    // still needs to know it may not edit, and an absent `home_writable` would
    // read as "not answered yet" rather than "no".
    ...homeWireForCaller(
      { type: "agent", source: agent.source, homeSpaceId: rawItem?.homeSpaceId ?? null },
      accessible,
    ),
    // The authoring history: who it was forked from, how many versions stand
    // behind it, whether the draft is ahead of them. A summary read omits it —
    // a launcher does not edit or publish.
    ...(summaryOnly
      ? {}
      : {
          version_count: versionCount,
          has_unarchived_changes: hasUnarchivedChanges,
          forked_from: rawItem?.forked_from ?? null,
        }),
    ...(authoring
      ? {
          manifest: m,
          updatedAt: rawItem.updatedAt,
          prompt: effectivePrompt,
        }
      : {}),
  };
  return { body, lockVersion: authoring && definition === "draft" ? rawItem.lockVersion : null };
}

/**
 * `GET` agent detail, behind its content read: the DTO plus `availability` in the request's space
 * ({@link detailAvailability}).
 */
export async function agentDetailHandler(c: Context<AppEnv>) {
  const itemId = getItemId(c);
  const placedHere = await isPackageReadableInSpace(c.get("spaceId"), itemId);
  const detail = await buildAgentDetailDto(c, {
    reach: c.get("contentRead"),
    version: c.req.query("version"),
    placedHere,
  });
  if (!detail) {
    throw notFound(`Agent '${itemId}' not found`);
  }
  const availability = await detailAvailability(c, itemId, "agent", placedHere);
  return sendPackageDetail(c, { ...detail, body: { ...detail.body, ...availability } });
}
