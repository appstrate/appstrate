// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Pencil, Pin, PinOff } from "lucide-react";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { TableRowActions } from "../table-row-actions";
import { ErrorState } from "../page-states";
import { OverridesPill } from "../settings/overrides-pill";
import { PinDeleteConfirm, PinFormModal } from "../integration-detail/pin-editor";
import {
  useDeleteOrgIntegrationPin,
  useOrgIntegrationPins,
  useResetSpacePins,
} from "../../hooks/use-org-integration-pins";
import { connectionOptionLabel } from "../../lib/connection-set";
import { PIN_MODE_KEYS, pinMode } from "../../lib/admin-pin-payload";
import { sameSet } from "../../lib/strings";

interface OrganizationPinProps {
  integrationId: string;
  agentPackageId: string;
}

interface PinSet {
  connection_ids: string[];
  allow_additional_connections: boolean;
}

/** The organization's pin of the agent for one integration: the read every part shares. */
function useOrganizationPin({ integrationId, agentPackageId }: OrganizationPinProps) {
  const query = useOrgIntegrationPins(integrationId, agentPackageId);
  return {
    ...query,
    pin: query.data?.pins.find((p) => p.agent_package_id === agentPackageId),
  };
}

/**
 * A pinned set as text: its connections (`unknown` names one the list does not hold), and « plus
 * celles de l'utilisateur » when members may add theirs.
 */
function pinSetLabel(
  t: TFunction,
  set: PinSet,
  connections: readonly { id: string; label: string; owner_name: string | null }[],
  unknown: string,
): string {
  const names =
    set.connection_ids.length === 0
      ? t("integration.admin.pinManagement.noConnection", { ns: "settings" })
      : set.connection_ids
          .map((id) => {
            const connection = connections.find((c) => c.id === id);
            return connection ? connectionOptionLabel(connection) : unknown;
          })
          .join(" · ");
  return set.allow_additional_connections
    ? `${names} · ${t(PIN_MODE_KEYS.plus, { ns: "settings" })}`
    : names;
}

/**
 * Under an integration of the agent in « Tous les espaces »: the connections the organization
 * imposes in every team space without its own (or none), whether members may add theirs, and the
 * spaces setting their own, each returned to the organization's by deleting it there.
 */
export function OrganizationPinSummary(props: OrganizationPinProps) {
  const { t } = useTranslation(["settings"]);
  const { pin, data, isLoading, error } = useOrganizationPin(props);
  const reset = useResetSpacePins(props.integrationId, props.agentPackageId);
  if (isLoading) return <Skeleton className="h-5 w-40" />;
  if (error) return <ErrorState error={error} compact />;
  if (!data) return null;
  if (!pin) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="organization-pin-none">
        {t("integration.admin.orgPin.none")}
      </p>
    );
  }
  const format = (value: unknown) =>
    pinSetLabel(
      t,
      value as PinSet,
      data.connections,
      t("integration.admin.orgPin.spaceConnection"),
    );
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="organization-pin">
      <p className="text-sm break-words">
        {pinSetLabel(
          t,
          { ...pin, allow_additional_connections: false },
          data.connections,
          t("integration.admin.unavailableConnection"),
        )}
      </p>
      <p className="text-muted-foreground text-xs">{t(PIN_MODE_KEYS[pinMode(pin)])}</p>
      {pin.overrides.length > 0 && (
        <div>
          <OverridesPill
            type="integration"
            overrides={pin.overrides.map((space) => ({
              id: space.id,
              name: space.name,
              value: space,
              can_reset: space.can_reset,
            }))}
            organization={{ value: pin, label: format(pin) }}
            format={format}
            same={(a, b) =>
              sameSet((a as PinSet).connection_ids, (b as PinSet).connection_ids) &&
              (a as PinSet).allow_additional_connections ===
                (b as PinSet).allow_additional_connections
            }
            reset={reset}
          />
        </div>
      )}
    </div>
  );
}

/**
 * « Définir », else « Modifier » and « Retirer » the organization's connections, through the pin
 * form and confirmation of a space's pin, writing the organization's level.
 */
export function OrganizationPinActions({
  agentName,
  integrationName,
  ...props
}: OrganizationPinProps & { agentName: string; integrationName: string }) {
  const { t } = useTranslation(["agents"]);
  const { pin, data } = useOrganizationPin(props);
  const remove = useDeleteOrgIntegrationPin(props.integrationId);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  if (!data) return null;
  const testId = (action: string) => `org-pin-${action}-${props.integrationId}`;
  return (
    <>
      <TableRowActions
        menuLabel={t("detail.connectionsTable.rowActions", { integration: integrationName })}
        isPending={remove.isPending}
        actions={
          pin
            ? [
                {
                  id: "edit-org-pin",
                  label: t("detail.connectionsTable.editOrganization"),
                  icon: Pencil,
                  onSelect: () => setEditing(true),
                  testId: testId("edit"),
                },
                {
                  id: "remove-org-pin",
                  label: t("detail.connectionsTable.removeOrganization"),
                  icon: PinOff,
                  onSelect: () => setRemoving(true),
                  destructive: true,
                  testId: testId("remove"),
                },
              ]
            : [
                {
                  id: "set-org-pin",
                  label: t("detail.connectionsTable.setOrganization"),
                  icon: Pin,
                  onSelect: () => setEditing(true),
                  testId: testId("set"),
                },
              ]
        }
      />
      {editing && (
        <PinFormModal
          packageId={props.integrationId}
          level="organization"
          pin={pin ?? null}
          agents={[{ agent_package_id: props.agentPackageId, display_name: agentName }]}
          agentId={props.agentPackageId}
          connections={data.connections}
          // A team space enforcing a default refuses an open pin: the server names it (409).
          enforcedDefault={false}
          onClose={() => setEditing(false)}
        />
      )}
      {removing && pin && (
        <PinDeleteConfirm
          level="organization"
          pin={pin}
          agent={agentName}
          isPending={remove.isPending}
          onClose={() => setRemoving(false)}
          onConfirm={() => remove.remove(props.agentPackageId, () => setRemoving(false))}
        />
      )}
    </>
  );
}
