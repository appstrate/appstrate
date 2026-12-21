// SPDX-License-Identifier: Apache-2.0

import type {
  ConnectionResolutionWarningCode,
  MissingIntegrationConnectionCode,
} from "@appstrate/core/integration";
import type { components } from "../../api/schema";
import i18n from "../../i18n";
import { noneChosenBy } from "../../lib/launch-warnings";

type IntegrationAgentResolution = components["schemas"]["IntegrationAgentResolution"];

/** `reconfigure`: the agent's `auth_key` is at fault (see below); no pick clears it. */
type EmptyPickerPrompt = "choose" | "connect" | "reconfigure";

/** The agent's `auth_key` serves none of its selected tools, or names an auth the integration lacks. */
const RECONFIGURE_CODES: ReadonlySet<MissingIntegrationConnectionCode> = new Set([
  "auth_key_serves_no_selected_tool",
  "auth_key_on_unauthenticated_integration",
]);

interface ResolutionView {
  /** The admin pin's set (`[]` pins none), else an enforced org default's. */
  lockedConnectionIds: string[];
  lockedBy: "admin_pin" | "org_default" | null;
  /** The lock is the organization's, inherited from « Tous les espaces » (the verdict's `level`). */
  lockedByOrganization: boolean;
  /**
   * The locked set always binds, and the run's pick (a launch override, else the member's pin)
   * adds to it: only under an admin pin open to additions. Closed, nothing adds to a lock.
   */
  additionsAllowed: boolean;
  /** The soft org default's whole stored set, incl. members candidates hide. */
  softDefaultIds: string[];
  /** That soft default is the organization's, inherited from « Tous les espaces » (`level`). */
  softDefaultByOrganization: boolean;
  /** Connection health, not run relevance (the server's `run_blocking`): bound, with no error. */
  resolved: boolean;
  emptyPickerPrompt: EmptyPickerPrompt;
}

/** The one reading of a server verdict shared by the picker and the agent block. */
export function describeResolution(resolution: IntegrationAgentResolution): ResolutionView {
  const { source, error_code: code, admin_pinned_connection_ids: adminPin } = resolution;
  const orgDefault = resolution.org_default_connection_ids ?? [];
  const lock =
    adminPin !== null
      ? { by: "admin_pin" as const, source: "admin_pin", ids: adminPin }
      : resolution.org_default_enforced
        ? { by: "org_default" as const, source: "org_default_enforced", ids: orgDefault }
        : null;
  return {
    lockedConnectionIds: lock?.ids ?? [],
    lockedBy: lock?.by ?? null,
    // `level` names the layer of `source`: it tells the lock's only when that layer is the lock's.
    lockedByOrganization: !!lock && source === lock.source && resolution.level === "organization",
    additionsAllowed: resolution.additional_connections_allowed,
    softDefaultIds: source === "org_default" ? orgDefault : [],
    softDefaultByOrganization: source === "org_default" && resolution.level === "organization",
    resolved: code === null && resolution.resolved_connection_ids.length > 0,
    emptyPickerPrompt:
      code === "must_choose_connection" || resolution.warning?.code === "must_choose_connection"
        ? "choose"
        : code !== null && RECONFIGURE_CODES.has(code)
          ? "reconfigure"
          : "connect",
  };
}

type ReadinessEntry = components["schemas"]["AgentConnectionReadiness"]["integrations"][number];

/**
 * `ready` when it binds no connection, binds a healthy set or is served without one; else
 * `required` when it refuses the run, `unbound` when the run starts without it.
 */
export function connectionStatus(
  entry: Pick<ReadinessEntry, "connection_required" | "run_blocking" | "resolution">,
): "ready" | "required" | "unbound" {
  const served = entry.resolution.warning?.code === "integration_served_without_connection";
  if (!entry.connection_required || served || describeResolution(entry.resolution).resolved) {
    return "ready";
  }
  return entry.run_blocking ? "required" : "unbound";
}

export const UNBOUND_LABEL_KEYS = {
  not_connected: "detail.integrationUnbound",
  must_choose_connection: "detail.integrationUnboundSharedOnly",
  auth_key_mismatch: "detail.integrationUnboundOtherAuth",
  integration_not_active: "detail.integrationUnboundInactive",
  integration_transport_unsupported: "detail.integrationUnboundTransport",
  integration_unbound: "detail.integrationUnboundNone",
  integration_served_without_connection: "detail.integrationServedWithoutConnection",
} as const satisfies Record<ConnectionResolutionWarningCode, string>;

/** Why the run starts without this integration — its launch warning — else `null`. */
export function unboundLabel(warning: IntegrationAgentResolution["warning"]): string | null {
  if (!warning) return null;
  const by = warning.code === "integration_unbound" ? noneChosenBy(warning.source) : null;
  return by
    ? i18n.t("detail.integrationUnboundNoneBy", { ns: "agents", by })
    : i18n.t(UNBOUND_LABEL_KEYS[warning.code], { ns: "agents" });
}

/** Who chose no connection for a required integration (which refuses the run), else `null`. */
export function requiredNoneLabel(
  resolution: Pick<IntegrationAgentResolution, "error_code" | "source">,
): string | null {
  if (resolution.error_code !== "required_integration_unbound") return null;
  const by = noneChosenBy(resolution.source);
  return by
    ? i18n.t("detail.integrationRequiredNoneBy", { ns: "agents", by })
    : i18n.t("detail.integrationRequiredNone", { ns: "agents" });
}
