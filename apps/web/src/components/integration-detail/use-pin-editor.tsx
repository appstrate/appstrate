// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import type { ConsumingAgentSummary, IntegrationPin } from "@appstrate/shared-types";
import {
  useIntegrationPins,
  useIntegrationConnections,
  useAgentsConsumingIntegration,
  useIntegrationOrgDefault,
  useDeleteIntegrationPin,
} from "../../hooks/use-integrations";
import {
  useDeleteOrgIntegrationPin,
  useOrgIntegrationPins,
} from "../../hooks/use-org-integration-pins";
import type { SettingLevel } from "../../lib/setting-level";
import { PinDeleteConfirm, PinFormModal, type PinForm, type StoredPin } from "./pin-editor";
import type { PinnableConnection } from "./connection-checkbox-list";

/** A pin as the editor holds it: a space's (inherited from the organization or its own), or the organization's. */
export type EditorPin = StoredPin & Pick<IntegrationPin, "level">;

/** Where the editor writes: the working space, or the organization for one agent. */
export type PinEditorScope =
  { level: "space" } | { level: "organization"; agent: ConsumingAgentSummary };

const SPACE: PinEditorScope = { level: "space" };

/**
 * An integration's admin pins at one level, as every screen that edits them needs them: the pins,
 * the connections a pin can name, the agents a pin can be written for, whether a space default is
 * enforced, and the pin's two dialogs, mounted only while open (closing abandons the draft). In a
 * space: the space's pins and those it inherits, the connections shared into it and its active
 * agents using the integration. For the organization: the agent's pin, and the connections shared
 * with every team space. The integration page's pins table and the agent's Connexions rows both edit
 * through it, so they open the same form and the same confirmation, and their writes invalidate the
 * same reads (`invalidateIntegrationQueries`: the pins, and every readiness verdict).
 */
export function usePinEditor(packageId: string, scope: PinEditorScope = SPACE): PinEditor {
  const orgAgent = scope.level === "organization" ? scope.agent : undefined;
  // Each level's reads run only at that level.
  const spacePackage = orgAgent ? undefined : packageId;
  const spacePins = useIntegrationPins(spacePackage);
  const spaceConnections = useIntegrationConnections(spacePackage);
  const spaceAgents = useAgentsConsumingIntegration(spacePackage);
  // An enforced default accepts only « exact »: no pin of this integration may leave it meanwhile.
  const { data: orgDefault } = useIntegrationOrgDefault(spacePackage);
  const orgRead = useOrgIntegrationPins(orgAgent && packageId, orgAgent?.agent_package_id);
  const deleteSpacePin = useDeleteIntegrationPin();
  const deleteOrgPin = useDeleteOrgIntegrationPin(packageId);

  const [form, setForm] = useState<PinForm | null>(null);
  const [toDelete, setToDelete] = useState<EditorPin | null>(null);

  const read = orgAgent
    ? {
        pins: orgRead.data?.pins.map((pin) => ({ ...pin, level: "organization" as const })),
        pinsLoading: orgRead.isLoading,
        pinsError: orgRead.error,
        connections: orgRead.data?.connections,
        connectionsLoading: orgRead.isLoading,
        connectionsError: orgRead.error,
        pinnable: orgRead.data?.connections ?? [],
        consumingAgents: [orgAgent],
        agentsLoading: false,
        agentsError: null,
        // A team space enforcing a default refuses an open pin: the server names it (409).
        enforcedDefault: false,
      }
    : {
        pins: spacePins.data,
        pinsLoading: spacePins.isLoading,
        pinsError: spacePins.error,
        connections: spaceConnections.data,
        connectionsLoading: spaceConnections.isLoading,
        connectionsError: spaceConnections.error,
        pinnable: (spaceConnections.data ?? []).filter((c) => c.shared_here),
        consumingAgents: spaceAgents.data,
        agentsLoading: spaceAgents.isLoading,
        agentsError: spaceAgents.error,
        enforcedDefault: orgDefault?.enforce === true,
      };
  const deleting = orgAgent ? deleteOrgPin.isPending : deleteSpacePin.isPending;

  const agentName = (id: string) =>
    read.consumingAgents?.find((a) => a.agent_package_id === id)?.display_name ?? id;
  const pinned = new Set((read.pins ?? []).map((p) => p.agent_package_id));
  const unpinnedAgents = (read.consumingAgents ?? []).filter(
    (a) => !pinned.has(a.agent_package_id),
  );
  const agentOf = (id: string): ConsumingAgentSummary => ({
    agent_package_id: id,
    display_name: agentName(id),
  });

  // Until the connections load, a stored member cannot be told unavailable, nor a set offered.
  const loaded = read.connections !== undefined;

  return {
    level: scope.level,
    ...read,
    unpinnedAgents,
    agentName,
    edit: loaded ? (pin) => setForm({ pin, agents: [agentOf(pin.agent_package_id)] }) : undefined,
    add: loaded
      ? (agentId) =>
          setForm({ pin: null, agents: agentId ? [agentOf(agentId)] : unpinnedAgents, agentId })
      : undefined,
    override: loaded
      ? (pin) =>
          setForm({
            pin: null,
            prefill: pin,
            agents: [agentOf(pin.agent_package_id)],
            agentId: pin.agent_package_id,
          })
      : undefined,
    remove: setToDelete,
    isDeleting: (pin) => deleting && toDelete?.agent_package_id === pin.agent_package_id,
    dialogs: (
      <>
        {form && (
          <PinFormModal
            packageId={packageId}
            level={scope.level}
            pin={form.pin}
            prefill={form.prefill}
            agents={form.agents}
            agentId={form.agentId}
            connections={read.pinnable}
            enforcedDefault={read.enforcedDefault}
            onClose={() => setForm(null)}
          />
        )}
        {/* Mounted only for the pin the menu named: no stale target, and only its button deletes. */}
        {toDelete && (
          <PinDeleteConfirm
            level={scope.level}
            pin={toDelete}
            agent={agentName(toDelete.agent_package_id)}
            isPending={deleting}
            onClose={() => setToDelete(null)}
            onConfirm={() => {
              const agentPackageId = toDelete.agent_package_id;
              const onSuccess = () => setToDelete(null);
              if (orgAgent) deleteOrgPin.remove(agentPackageId, onSuccess);
              else
                deleteSpacePin.mutate(
                  { params: { path: { packageId, agentPackageId } } },
                  { onSuccess },
                );
            }}
          />
        )}
      </>
    ),
  };
}

export interface PinEditor {
  level: SettingLevel;
  pins: EditorPin[] | undefined;
  pinsLoading: boolean;
  pinsError: unknown;
  /** Undefined while loading: an unknown connection is then not yet "unavailable". */
  connections: PinnableConnection[] | undefined;
  connectionsLoading: boolean;
  /** Set when the connections could not be read: no pin can then be added or edited. */
  connectionsError: unknown;
  agentsLoading: boolean;
  /** Set when the consuming agents could not be read: an empty list would then read « no agent ». */
  agentsError: unknown;
  /**
   * The agents a pin can be written for: in a space, its active agents using the integration; for
   * the organization, the agent of the scope.
   */
  consumingAgents: ConsumingAgentSummary[] | undefined;
  /** The connections a pin can name: shared into the space, or with every team space. */
  pinnable: PinnableConnection[];
  /** The consuming agents without a pin yet, their own or one they inherit. */
  unpinnedAgents: ConsumingAgentSummary[];
  agentName: (agentPackageId: string) => string;
  /** Opens the form on a stored pin, its agent fixed. Undefined until the connections load. */
  edit: ((pin: EditorPin) => void) | undefined;
  /**
   * Opens the form for a new pin: its agent fixed to `agentId`, else chosen among the agents
   * without one. Undefined until the connections load.
   */
  add: ((agentId?: string) => void) | undefined;
  /**
   * Opens the form for the space's own pin of an agent inheriting the organization's
   * (`level: "organization"`), prefilled with it. Undefined until the connections load.
   */
  override: ((pin: EditorPin) => void) | undefined;
  /** Asks to delete the pin at the editor's level: only the confirmation's button deletes. */
  remove: (pin: EditorPin) => void;
  /** Only the pin being deleted shows the spinner. */
  isDeleting: (pin: EditorPin) => boolean;
  /** The form and the confirmation, for the caller to render. */
  dialogs: ReactNode;
}
