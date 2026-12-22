// SPDX-License-Identifier: Apache-2.0

import type {
  ConnectionResolutionSource,
  ConnectionResolutionWarningCode,
} from "@appstrate/core/integration";
import i18n from "../i18n";
import type { components } from "../api/schema";
import { integrationIdOfField } from "./connection-choice";
import { isSpaceId, packageRest, type StudioRest, type StudioSpace } from "./addresses";
import { agentConnectionsTabVisible } from "./agent-configuration-sections";
import { agentConfigurationHref } from "./settings-section-href";

/** One `warnings[]` item: an integration the run starts without, or something about its skills. */
export type LaunchWarning = components["schemas"]["LaunchWarnings"]["warnings"][number];

/** A run (always the viewer's), or a schedule running as `userId`. */
export type LaunchTarget = { kind: "run" } | { kind: "schedule"; userId: string | null };

/** Whether the run binds the VIEWER's connections, the only ones the Connexions tab offers. */
export function isViewersLaunch(target: LaunchTarget, viewerId: string | undefined): boolean {
  return target.kind === "run" || (target.userId !== null && target.userId === viewerId);
}

/**
 * Where « Connecter » leads: the agent's Connexions in the launch's space (`launchSpaceId`, else the
 * working one), reached and granted there; `null` when the tab is not offered. Its pickers hold the
 * VIEWER's connections, so only for their own launch.
 */
export function connectActionHref(input: {
  target: LaunchTarget;
  viewerId: string | undefined;
  agentPackageId: string;
  launchSpaceId: string | null;
  workingSpaceId: string | null;
  studio: (rest: StudioRest, space?: StudioSpace) => string;
  canReach: (path: string) => boolean;
  grants: (spaceId: string | undefined, permission: string) => boolean;
}): string | null {
  if (!isViewersLaunch(input.target, input.viewerId)) return null;
  const launchSpace = input.launchSpaceId ?? input.workingSpaceId;
  const space = isSpaceId(launchSpace) ? launchSpace : undefined;
  const agentPath = input.studio(packageRest("agent", input.agentPackageId), space);
  const offered =
    input.canReach(agentPath) && agentConnectionsTabVisible((p) => input.grants(space, p));
  return offered ? agentConfigurationHref(agentPath, "connections") : null;
}

/** The layers that can choose `[]`: an org default is never empty, and the fallback binds. */
type NoneChoosingSource = Exclude<
  ConnectionResolutionSource,
  "org_default" | "org_default_enforced" | "fallback_auto"
>;

const NONE_CHOSEN_BY_KEYS = {
  admin_pin: "noneChosenBy.adminPin",
  run_override: "noneChosenBy.runOverride",
  schedule_override: "noneChosenBy.scheduleOverride",
  member_pin: "noneChosenBy.memberPin",
} as const satisfies Record<NoneChoosingSource, string>;

const choosesNone = (source: ConnectionResolutionSource): source is NoneChoosingSource =>
  source in NONE_CHOSEN_BY_KEYS;

/** The layer that chose no connection, as an `agents` phrase; `null` when none is named. */
export function noneChosenBy(source: ConnectionResolutionSource | null | undefined): string | null {
  if (!source || !choosesNone(source)) return null;
  return i18n.t(NONE_CHOSEN_BY_KEYS[source], { ns: "agents" });
}

// Full literal keys: the locale guard cannot see a key built from a template string.
const MESSAGE_KEYS = { run: "launchWarnings.run", schedule: "launchWarnings.schedule" } as const;
const SERVED_MESSAGE_KEYS = {
  run: "launchWarnings.runWithoutConnection",
  schedule: "launchWarnings.scheduleWithoutConnection",
} as const;
const SERVED = "integration_served_without_connection";
/** `remedy`: what the Connexions tab offers for it — a new connection, or a choice among those shared. */
const CAUSES = {
  not_connected: { key: "launchWarnings.cause.notConnected", remedy: "connect" },
  must_choose_connection: { key: "launchWarnings.cause.sharedOnly", remedy: "choose" },
  auth_key_mismatch: { key: "launchWarnings.cause.otherAuthMethod", remedy: "connect" },
  integration_not_active: { key: "launchWarnings.cause.inactive", remedy: null },
  integration_transport_unsupported: { key: "launchWarnings.cause.transport", remedy: null },
  integration_unbound: { key: "launchWarnings.cause.chosenNone", remedy: null },
  [SERVED]: { key: "launchWarnings.cause.servedWithoutConnection", remedy: "connect" },
} as const satisfies Record<
  ConnectionResolutionWarningCode,
  { key: string; remedy: "connect" | "choose" | null }
>;

/** An integration's warning: the run starts without it. */
type IntegrationWarning = components["schemas"]["ConnectionResolutionWarning"];

const isIntegrationWarning = (w: LaunchWarning): w is IntegrationWarning =>
  w.field.startsWith("integrations.") && w.code in CAUSES;

/** Each warned integration, once, in the server's order, with its first item. */
function warningsByIntegration(
  warnings: readonly LaunchWarning[],
): Map<string, IntegrationWarning> {
  const byId = new Map<string, IntegrationWarning>();
  for (const w of warnings) {
    if (!isIntegrationWarning(w)) continue;
    const id = integrationIdOfField(w.field);
    if (!byId.has(id)) byId.set(id, w);
  }
  return byId;
}

/** Why integrations started without a connection, for warnings sharing one cause. */
export function causeSentence(
  w: { code: ConnectionResolutionWarningCode; source?: ConnectionResolutionSource | null },
  count = 1,
): string {
  const by = w.code === "integration_unbound" ? noneChosenBy(w.source) : null;
  return by
    ? i18n.t("launchWarnings.cause.chosenNoneBy", { ns: "agents", count, by })
    : i18n.t(CAUSES[w.code].key, { ns: "agents", count });
}

/** The integrations {@link launchWarningsToast} names; empty when it has nothing to say. */
export function warnedIntegrationIds(warnings: readonly LaunchWarning[]): string[] {
  return [...warningsByIntegration(warnings).keys()];
}

/** Whether a warning's integration asks the Connexions tab for something it can give. */
export function connectActionHelps(
  warnings: readonly LaunchWarning[],
  canAddConnection: (integrationId: string) => boolean,
): boolean {
  return [...warningsByIntegration(warnings)].some(([id, w]) => {
    const { remedy } = CAUSES[w.code];
    return remedy === "choose" || (remedy === "connect" && canAddConnection(id));
  });
}

/**
 * The space whose readiness tells whether "Connecter" can help a launch's warnings: the launch's
 * own (`launchSpaceId`, else the working one its request went to); `null`, read none, when no
 * warned integration is cleared by a connection.
 */
export function launchReadinessSpace(
  warnings: readonly LaunchWarning[],
  launchSpaceId: string | null,
  workingSpaceId: string | null,
): string | null {
  const asksConnect = [...warningsByIntegration(warnings).values()].some(
    (w) => CAUSES[w.code].remedy === "connect",
  );
  return asksConnect ? (launchSpaceId ?? workingSpaceId) : null;
}

/**
 * The one toast a launch's warnings make, or `null` when there is nothing to say. The integrations
 * served without a connection run: the message names only those left out, the description adds
 * the others.
 */
export function launchWarningsToast(input: {
  kind: LaunchTarget["kind"];
  warnings: readonly LaunchWarning[];
  nameOf: (integrationId: string) => string;
}): { message: string; description: string } | null {
  const entries = [...warningsByIntegration(input.warnings)];
  if (entries.length === 0) return null;
  const names = (list: typeof entries) => list.map(([id]) => input.nameOf(id)).join(", ");
  const served = entries.filter(([, w]) => w.code === SERVED);
  const leftOut = entries.filter(([, w]) => w.code !== SERVED);
  const [first] = leftOut;
  if (!first) {
    const count = served.length;
    return {
      message: i18n.t(SERVED_MESSAGE_KEYS[input.kind], {
        ns: "agents",
        count,
        names: names(served),
      }),
      description: i18n.t(CAUSES[SERVED].key, { ns: "agents", count }),
    };
  }
  const count = leftOut.length;
  const oneCause = leftOut.every(
    ([, w]) => w.code === first[1].code && w.source === first[1].source,
  );
  const cause = oneCause
    ? causeSentence(first[1], count)
    : i18n.t("launchWarnings.cause.other", { ns: "agents", count });
  return {
    message: i18n.t(MESSAGE_KEYS[input.kind], { ns: "agents", count, names: names(leftOut) }),
    description:
      served.length === 0
        ? cause
        : `${cause} ${i18n.t("launchWarnings.alsoServedWithoutConnection", {
            ns: "agents",
            count: served.length,
            names: names(served),
          })}`,
  };
}

const SKILL_FIELD = "skills.";

/**
 * The toast of the skills whose scripts the run cannot execute, or `null` when none is warned.
 * `sandboxAvailable`: this instance has a sandbox backend (`features.localIntegrations`); without
 * one, declaring the Sandbox integration would only make the launch refuse, so the cause says so.
 */
export function skillScriptsToast(
  warnings: readonly LaunchWarning[],
  sandboxAvailable: boolean,
): { message: string; description: string } | null {
  const ids = [
    ...new Set(
      warnings
        .filter((w) => w.code === "skill_scripts_need_sandbox" && w.field.startsWith(SKILL_FIELD))
        .map((w) => w.field.slice(SKILL_FIELD.length)),
    ),
  ];
  if (ids.length === 0) return null;
  return {
    message: i18n.t("launchWarnings.skillScripts", {
      ns: "agents",
      count: ids.length,
      names: ids.join(", "),
    }),
    description: i18n.t(
      sandboxAvailable
        ? "launchWarnings.skillScriptsCause"
        : "launchWarnings.skillScriptsNoSandbox",
      { ns: "agents", count: ids.length },
    ),
  };
}

/** The toast of a run whose skills loaded at start fill much of the model's context, or `null`. */
export function skillsContextToast(
  warnings: readonly LaunchWarning[],
): { message: string; description: string } | null {
  if (!warnings.some((w) => w.code === "skills_fill_context")) return null;
  return {
    message: i18n.t("launchWarnings.skillsContext", { ns: "agents" }),
    description: i18n.t("launchWarnings.skillsContextCause", { ns: "agents" }),
  };
}

/** The toast of a run that ends before the time its agent declares, or `null`. */
export function timeoutToast(
  warnings: readonly LaunchWarning[],
): { message: string; description: string } | null {
  if (!warnings.some((w) => w.code === "timeout_capped")) return null;
  return {
    message: i18n.t("launchWarnings.timeoutCapped", { ns: "agents" }),
    description: i18n.t("launchWarnings.timeoutCappedCause", { ns: "agents" }),
  };
}
