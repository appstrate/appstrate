// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { AdminPinValue } from "@appstrate/shared-types";
import { ErrorState } from "../page-states";
import { OverridesPill } from "../settings/overrides-pill";
import { PinConnectionNames } from "../integration-detail/pin-connection-names";
import { useOrgIntegrationPin, useResetSpacePins } from "../../hooks/use-org-integration-pins";
import { PIN_MODE_KEYS, pinMode } from "../../lib/admin-pin-payload";
import { pinConnectionEntries, pinConnectionsText } from "../../lib/connection-set";
import { sameSet } from "../../lib/strings";

/**
 * Under an integration of the agent in « Tous les espaces »: the connections the organization
 * imposes in every team space without its own (or none), whether members may add theirs, and the
 * spaces setting their own, each returned to the organization's by deleting it there. Unreadable
 * (404: the reader reads the integration in none of their team spaces), it says so.
 */
export function OrganizationPinSummary({
  integrationId,
  agentPackageId,
}: {
  integrationId: string;
  agentPackageId: string;
}) {
  const { t } = useTranslation("settings");
  const { data, isLoading, error } = useOrgIntegrationPin(integrationId, agentPackageId);
  const reset = useResetSpacePins(integrationId, agentPackageId);
  if (isLoading) return <Skeleton className="h-5 w-40" />;
  if (error) return <ErrorState error={error} compact />;
  if (data === null) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="organization-pin-unreadable">
        {t("integration.admin.orgPin.noTeamSpace")}
      </p>
    );
  }
  if (!data) return null;
  const pin: AdminPinValue | null =
    data.connection_ids === null
      ? null
      : {
          connection_ids: data.connection_ids,
          allow_additional_connections: data.allow_additional_connections,
        };
  const noConnection = t("integration.admin.pinManagement.noConnection");
  const none = t("integration.admin.orgPin.none");
  const describe = (set: AdminPinValue, missing: string) => {
    const names =
      set.connection_ids.length === 0
        ? noConnection
        : pinConnectionsText(pinConnectionEntries(set.connection_ids, data.connections, missing));
    return set.allow_additional_connections ? `${names} · ${t(PIN_MODE_KEYS.plus)}` : names;
  };
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="organization-pin">
      {pin ? (
        <>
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
        </>
      ) : (
        <p className="text-muted-foreground text-sm" data-testid="organization-pin-none">
          {none}
        </p>
      )}
      {data.overrides.length > 0 && (
        <div>
          <OverridesPill
            type="integration"
            overrides={data.overrides}
            organization={{
              value: pin,
              label: pin ? describe(pin, t("integration.admin.unavailableConnection")) : none,
            }}
            // A space's own pin may name a connection shared with that space alone.
            format={(value) =>
              describe(value as AdminPinValue, t("integration.admin.orgPin.spaceConnection"))
            }
            same={(a, b) =>
              a !== null &&
              b !== null &&
              sameSet((a as AdminPinValue).connection_ids, (b as AdminPinValue).connection_ids) &&
              (a as AdminPinValue).allow_additional_connections ===
                (b as AdminPinValue).allow_additional_connections
            }
            reset={reset}
          />
        </div>
      )}
    </div>
  );
}
