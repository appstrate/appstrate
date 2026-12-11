// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { useQueries } from "@tanstack/react-query";
import type {
  AdminPinValue,
  ConsumingAgentSummary,
  IntegrationConnection,
  IntegrationPin,
} from "@appstrate/shared-types";
import {
  useIntegrationPins,
  useIntegrationConnections,
  useAgentsConsumingIntegration,
  useSpaceIntegrationDefault,
  useDeleteAdminPin,
} from "../../hooks/use-integrations";
import {
  orgPinQuery,
  useOrgIntegrationDefault,
  useOrgIntegrationPin,
} from "../../hooks/use-org-integrations";
import { useOrgOnlyScope } from "../../hooks/use-org-scope";
import { usePermissions } from "../../hooks/use-permissions";
import { orgPinOf } from "../../lib/admin-pin-payload";
import { orgDefaultOf } from "../../lib/connection-set";
import type { SettingLevel } from "../../lib/setting-level";
import type { PinRemoval } from "../package-detail/pin-row-actions";
import { PinDeleteConfirm, PinFormModal, type EditorPin, type PinForm } from "./pin-editor";
import type { PinnableConnection } from "./connection-checkbox-list";

/**
 * The pin's two dialogs at `level`, mounted only while open (closing abandons the draft): the form
 * and the delete confirmation, whose button deletes. The integration page's pins table and
 * the agent's Connexions rows open the same two, and their writes invalidate the same reads
 * (`invalidateIntegrationQueries`: the pins, and every readiness verdict).
 */
function usePinDialogs({
  packageId,
  level,
  pinnable,
  enforcedDefault,
  agentName,
}: {
  packageId: string;
  level: SettingLevel;
  pinnable: PinnableConnection[];
  /** An enforced default accepts only « exact »: no pin of this integration may leave it meanwhile. */
  enforcedDefault: boolean;
  agentName: (agentPackageId: string) => string;
}) {
  const deletion = useDeleteAdminPin(packageId, level);
  const [form, setForm] = useState<PinForm | null>(null);
  const [toDelete, setToDelete] = useState<EditorPin | null>(null);
  return {
    edit: (pin: EditorPin) =>
      setForm({
        pin,
        agents: [
          { agent_package_id: pin.agent_package_id, display_name: agentName(pin.agent_package_id) },
        ],
      }),
    create: (form: Omit<PinForm, "pin">) => setForm({ pin: null, ...form }),
    remove: (pin: EditorPin) => setToDelete(pin),
    // A refusal is toasted by the mutation cache, and closes the confirmation.
    reset: (pin: EditorPin, onSuccess: () => void) =>
      void deletion.mutateAsync(pin.agent_package_id).then(onSuccess, () => {}),
    isDeleting: (pin: EditorPin) =>
      deletion.isPending && deletion.variables === pin.agent_package_id,
    dialogs: (
      <>
        {form && (
          <PinFormModal
            packageId={packageId}
            level={level}
            pin={form.pin}
            prefill={form.prefill}
            agents={form.agents}
            agentId={form.agentId}
            connections={pinnable}
            enforcedDefault={enforcedDefault}
            onClose={() => setForm(null)}
          />
        )}
        {/* Mounted only for the pin the menu named: no stale target, and only its button deletes. */}
        {toDelete && (
          <PinDeleteConfirm
            level={level}
            pin={toDelete}
            agent={agentName(toDelete.agent_package_id)}
            isPending={deletion.isPending}
            onClose={() => setToDelete(null)}
            onConfirm={() =>
              deletion.mutate(toDelete.agent_package_id, { onSuccess: () => setToDelete(null) })
            }
          />
        )}
      </>
    ),
  };
}

/**
 * An integration's admin pins in the working space, as every screen that edits them needs them:
 * the space's pins and those it inherits from the organization, the connections shared into it,
 * its active agents using the integration, whether its default is enforced, and the dialogs.
 */
export function useSpacePinEditor(packageId: string): PinEditor {
  const { data: pins, isLoading: pinsLoading, error: pinsError } = useIntegrationPins(packageId);
  const {
    data: connections,
    isLoading: connectionsLoading,
    error: connectionsError,
  } = useIntegrationConnections(packageId);
  const {
    data: consumingAgents,
    isLoading: agentsLoading,
    error: agentsError,
  } = useAgentsConsumingIntegration(packageId);
  const { data: defaultInForce } = useSpaceIntegrationDefault(packageId);
  // A team space's own pin replaces the organization's, read to say so beside it.
  const { inPersonalSpace } = usePermissions();
  const orgScope = useOrgOnlyScope();
  const ownIds = inPersonalSpace
    ? []
    : (pins ?? []).filter((p) => p.level === "space").map((p) => p.agent_package_id);
  const orgPins = useQueries({
    queries: ownIds.map((id) => ({
      ...orgPinQuery(packageId, id, orgScope.header),
      enabled: orgScope.enabled,
    })),
  });
  const organizationPinOf = (pin: EditorPin): OrganizationPinState => {
    const read = orgPins[ownIds.indexOf(pin.agent_package_id)];
    if (!read) return { kind: "none" };
    if (read.error) return { kind: "error", error: read.error };
    if (read.data === undefined) return { kind: "pending" };
    const organization = read.data && orgPinOf(read.data);
    // A 404 (`null`): the organization's pin does not reach this reader, none to name.
    return read.data && organization
      ? { kind: "organization", pin: organization, connections: read.data.connections }
      : { kind: "none" };
  };

  const pinnable = (connections ?? []).filter((c) => c.shared_here);
  const agentName = (id: string) =>
    consumingAgents?.find((a) => a.agent_package_id === id)?.display_name ?? id;
  const agentOf = (id: string): ConsumingAgentSummary => ({
    agent_package_id: id,
    display_name: agentName(id),
  });
  const pinned = new Set((pins ?? []).map((p) => p.agent_package_id));
  const unpinnedAgents = (consumingAgents ?? []).filter((a) => !pinned.has(a.agent_package_id));
  const dialogs = usePinDialogs({
    packageId,
    level: "space",
    pinnable,
    enforcedDefault: defaultInForce?.enforce === true,
    agentName,
  });

  // Until the connections load, a stored member cannot be told unavailable, nor a set offered.
  const loaded = connections !== undefined;

  return {
    level: "space",
    pins,
    pinsLoading,
    pinsError,
    connections,
    connectionsLoading,
    connectionsError,
    agentsLoading,
    agentsError,
    consumingAgents,
    pinnable,
    unpinnedAgents,
    agentName,
    edit: loaded ? dialogs.edit : undefined,
    add: loaded
      ? (agentId) =>
          dialogs.create({ agents: agentId ? [agentOf(agentId)] : unpinnedAgents, agentId })
      : undefined,
    override: loaded
      ? (pin) =>
          dialogs.create({
            prefill: pin,
            agents: [agentOf(pin.agent_package_id)],
            agentId: pin.agent_package_id,
          })
      : undefined,
    remove: dialogs.remove,
    removal: (pin) => REMOVAL[organizationPinOf(pin).kind],
    organizationPinOf,
    reset: dialogs.reset,
    isDeleting: dialogs.isDeleting,
    dialogs: dialogs.dialogs,
  };
}

/**
 * What a space's own pin falls back to once deleted: the organization's (read here, with the
 * connections it may name), or none, the integration's general rule (in a personal space too).
 */
export type OrganizationPinState =
  | { kind: "none" }
  | { kind: "pending" }
  | { kind: "error"; error: unknown }
  | { kind: "organization"; pin: AdminPinValue; connections: PinnableConnection[] };

/** « Retirer » says where the agent goes: offered on none, replaced by « Rétablir » otherwise. */
const REMOVAL = {
  none: "offered",
  pending: "waiting",
  error: "waiting",
  organization: "replaced",
} as const satisfies Record<OrganizationPinState["kind"], PinRemoval>;

export interface PinEditor {
  level: "space";
  pins: IntegrationPin[] | undefined;
  pinsLoading: boolean;
  pinsError: unknown;
  /** Undefined while loading: an unknown connection is then not yet "unavailable". */
  connections: IntegrationConnection[] | undefined;
  connectionsLoading: boolean;
  /** Set when the connections could not be read: no pin can then be added or edited. */
  connectionsError: unknown;
  agentsLoading: boolean;
  /** Set when the consuming agents could not be read: an empty list would then read « no agent ». */
  agentsError: unknown;
  /** The agents active in the space that use the integration: the only ones a pin can be written for. */
  consumingAgents: ConsumingAgentSummary[] | undefined;
  /** The connections shared into this space: the ones a pin can name. */
  pinnable: IntegrationConnection[];
  /** The consuming agents without a pin yet, their own or one they inherit. */
  unpinnedAgents: ConsumingAgentSummary[];
  agentName: (agentPackageId: string) => string;
  /** Opens the form on the space's own pin, its agent fixed. Undefined until the connections load. */
  edit: ((pin: EditorPin) => void) | undefined;
  /**
   * Opens the form for a new pin: its agent fixed to `agentId`, else chosen among the agents
   * without one. Undefined until the connections load.
   */
  add: ((agentId?: string) => void) | undefined;
  /**
   * Opens the form for the space's own pin of an agent inheriting the organization's, prefilled
   * with it. Undefined until the connections load.
   */
  override: ((pin: EditorPin) => void) | undefined;
  /** Asks to delete the space's own pin: only the confirmation's button deletes. */
  remove: (pin: EditorPin) => void;
  /** Whether « Retirer » is offered on a space's own pin (`pinRowActions`). */
  removal: (pin: EditorPin) => PinRemoval;
  /** The organization's pin a space's own replaces. */
  organizationPinOf: (pin: EditorPin) => OrganizationPinState;
  /** Deletes the space's own pin, back to the organization's, then `onSuccess`. */
  reset: (pin: EditorPin, onSuccess: () => void) => void;
  /** Only the pin being deleted shows the spinner. */
  isDeleting: (pin: EditorPin) => boolean;
  /** The form and the confirmation, for the caller to render. */
  dialogs: ReactNode;
}

/**
 * The organization's admin pin of one agent, as its row in « Tous les espaces » edits it: the
 * read (`null` when the reader holds the integration in no team space), the pin (none while the
 * organization sets none), and the dialogs naming the connections shared with every team space,
 * « plus » locked while the organization's default is enforced.
 */
export function useOrgPinEditor(packageId: string, agent: ConsumingAgentSummary) {
  const { data: read, isLoading } = useOrgIntegrationPin(packageId, agent.agent_package_id);
  const { data: orgDefault } = useOrgIntegrationDefault(packageId);
  // Until the default is read, « plus » would be offered where the server may refuse it (409).
  const loaded = read !== undefined && orgDefault !== undefined;
  const orgPin = read && orgPinOf(read);
  const pin: EditorPin | undefined = orgPin
    ? { ...orgPin, agent_package_id: agent.agent_package_id, level: "organization" }
    : undefined;
  const dialogs = usePinDialogs({
    packageId,
    level: "organization",
    pinnable: read?.connections ?? [],
    // The organization's enforced default refuses an open pin; a team space enforcing its own
    // refuses it too, and the server names it (409).
    enforcedDefault: orgDefaultOf(orgDefault)?.enforce === true,
    agentName: () => agent.display_name,
  });
  return {
    level: "organization" as const,
    read,
    loading: isLoading,
    pin,
    edit: loaded ? dialogs.edit : undefined,
    add: loaded
      ? () => dialogs.create({ agents: [agent], agentId: agent.agent_package_id })
      : undefined,
    remove: dialogs.remove,
    isDeleting: dialogs.isDeleting,
    dialogs: dialogs.dialogs,
  };
}
