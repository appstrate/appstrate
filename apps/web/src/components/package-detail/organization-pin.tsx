// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import { ErrorState } from "../page-states";
import { OverridesPill } from "../settings/overrides-pill";
import { PinConnectionNames } from "../integration-detail/pin-connection-names";
import { useOrgIntegrationPins, useResetSpacePins } from "../../hooks/use-org-integration-pins";
import { ApiError } from "../../api/errors";
import { PIN_MODE_KEYS, pinMode } from "../../lib/admin-pin-payload";
import { pinConnectionEntries, pinConnectionsText } from "../../lib/connection-set";
import { sameSet } from "../../lib/strings";

interface PinSet {
  connection_ids: string[];
  allow_additional_connections: boolean;
}

/**
 * Under an integration of the agent in « Tous les espaces »: the connections the organization
 * imposes in every team space without its own (or none), whether members may add theirs, and the
 * spaces setting their own, each returned to the organization's by deleting it there. An
 * integration readable in no team space of the reader (404) has no organization's pin to show.
 */
export function OrganizationPinSummary({
  integrationId,
  agentPackageId,
}: {
  integrationId: string;
  agentPackageId: string;
}) {
  const { t } = useTranslation(["settings"]);
  const { data, isLoading, error } = useOrgIntegrationPins(integrationId, agentPackageId);
  const reset = useResetSpacePins(integrationId, agentPackageId);
  if (isLoading) return <Skeleton className="h-5 w-40" />;
  if (error instanceof ApiError && error.status === 404) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="organization-pin-no-team-space">
        {t("integration.admin.orgPin.noTeamSpace")}
      </p>
    );
  }
  if (error) return <ErrorState error={error} compact />;
  if (!data) return null;
  const pin = data.pins.find((p) => p.agent_package_id === agentPackageId);
  if (!pin) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="organization-pin-none">
        {t("integration.admin.orgPin.none")}
      </p>
    );
  }
  const noConnection = t("integration.admin.pinManagement.noConnection");
  // A space's own pin may name a connection shared with that space alone.
  const format = (value: unknown) => {
    const set = value as PinSet;
    const names =
      set.connection_ids.length === 0
        ? noConnection
        : pinConnectionsText(
            pinConnectionEntries(
              set.connection_ids,
              data.connections,
              t("integration.admin.orgPin.spaceConnection"),
            ),
          );
    return set.allow_additional_connections ? `${names} · ${t(PIN_MODE_KEYS.plus)}` : names;
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="organization-pin">
      <p className="text-sm break-words">
        {pin.connection_ids.length === 0 ? (
          noConnection
        ) : (
          <PinConnectionNames
            entries={pinConnectionEntries(
              pin.connection_ids,
              data.connections,
              t("integration.admin.unavailableConnection"),
            )}
          />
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
