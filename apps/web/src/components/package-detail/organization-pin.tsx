// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { AdminPinValue } from "@appstrate/shared-types";
import { ErrorState } from "../page-states";
import { IntegrationOverridesPill } from "../integration-detail/integration-overrides-pill";
import { PinConnectionNames } from "../integration-detail/pin-connection-names";
import type { PinnableConnection } from "../integration-detail/connection-checkbox-list";
import type { EditorPin } from "../integration-detail/pin-editor";
import type { PinEditor } from "../integration-detail/use-pin-editor";
import { OrganizationValueNote } from "../settings/organization-value-note";
import { useOrgIntegrationPin, useResetOrgPinSpaces } from "../../hooks/use-org-integrations";
import {
  PIN_MODE_KEYS,
  orgPinOf,
  pinMode,
  pinResetConsequence,
  samePin,
} from "../../lib/admin-pin-payload";
import {
  pinConnectionEntries,
  pinConnectionsText,
  type PinConnectionEntry,
} from "../../lib/connection-set";
import { errorMessage } from "../../lib/mutation-error";
import { organizationValueNote } from "../../lib/setting-level";

/** A pin's connections, or « Aucune connexion ». */
function pinEntries(
  t: TFunction,
  pin: AdminPinValue,
  connections: readonly PinnableConnection[],
  missing: string,
): PinConnectionEntry[] {
  return pin.connection_ids.length === 0
    ? [{ id: "none", label: t("integration.admin.pinManagement.noConnection"), missing: false }]
    : pinConnectionEntries(pin.connection_ids, connections, missing);
}

/** A pin as one line: its connections, then « Toute connexion en plus » when open. */
function describePin(
  t: TFunction,
  pin: AdminPinValue,
  connections: readonly PinnableConnection[],
  missing: string,
): string {
  return pinConnectionsText([
    ...pinEntries(t, pin, connections, missing),
    ...(pin.allow_additional_connections
      ? [{ id: "plus", label: t(PIN_MODE_KEYS.plus), missing: false }]
      : []),
  ]);
}

/** The loaded summary's shape: the connections' line, then the mode's. */
export function OrganizationPinSkeleton() {
  return (
    <div className="flex min-w-0 flex-col gap-1.5" aria-hidden>
      <div className="flex h-5 items-center">
        <Skeleton className="h-3.5 w-48 max-w-full" />
      </div>
      <div className="flex h-4 items-center">
        <Skeleton className="h-3 w-32" />
      </div>
    </div>
  );
}

/**
 * Under an integration of the agent in « Tous les espaces »: the connections the organization
 * imposes in every team space without its own (or none), whether members may add theirs, and the
 * spaces setting their own, returned to the organization's by its reset door. Unreadable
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
  const reset = useResetOrgPinSpaces(integrationId, agentPackageId);
  if (isLoading) return <OrganizationPinSkeleton />;
  if (error) return <ErrorState error={error} compact />;
  if (data === null) {
    return (
      <p className="text-muted-foreground text-sm" data-testid="organization-pin-unreadable">
        {t("integration.admin.organization.noTeamSpace")}
      </p>
    );
  }
  if (!data) return null;
  const pin = orgPinOf(data);
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="organization-pin">
      {pin ? (
        <>
          <p className="text-sm break-words">
            <PinConnectionNames
              entries={pinEntries(
                t,
                pin,
                data.connections,
                t("integration.admin.unavailableConnection"),
              )}
            />
          </p>
          <p className="text-muted-foreground text-xs">{t(PIN_MODE_KEYS[pinMode(pin)])}</p>
        </>
      ) : (
        <p className="text-muted-foreground text-sm" data-testid="organization-pin-none">
          {t("integration.admin.orgPin.none")}
        </p>
      )}
      {data.overrides.length > 0 && (
        <div>
          <IntegrationOverridesPill
            overrides={data.overrides}
            value={pin}
            none={t("integration.admin.orgPin.none")}
            describe={(value, missing) => describePin(t, value, data.connections, missing)}
            same={samePin}
            reset={reset}
            consequence={pinResetConsequence}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Under a team space's own pin of an agent: the organization's pin it replaces, with « Rétablir »
 * deleting the space's own (after a confirmation when that does more than restore it). Nothing
 * when the organization sets none, or in a personal space, which never inherits it.
 */
export function OrganizationPinNote({
  editor,
  pin,
}: {
  editor: Pick<PinEditor, "organizationPinOf" | "reset" | "isDeleting">;
  pin: EditorPin;
}) {
  const { t } = useTranslation("settings");
  const organization = editor.organizationPinOf(pin);
  if (organization.kind === "pending") return <Skeleton className="h-3 w-40" />;
  if (organization.kind === "error") {
    return <span className="text-warning text-xs">{errorMessage(organization.error)}</span>;
  }
  if (organization.kind !== "organization") return null;
  const text = organizationValueNote(t, {
    own: pin,
    inherited: organization.pin,
    inheritedLabel: describePin(
      t,
      organization.pin,
      organization.connections,
      t("integration.admin.unavailableConnection"),
    ),
    same: samePin,
  });
  const consequence = pinResetConsequence(organization.pin, pin);
  return (
    text && (
      <OrganizationValueNote
        text={text}
        consequence={consequence && t(consequence)}
        onReset={(done) => editor.reset(pin, done)}
        disabled={editor.isDeleting(pin)}
      />
    )
  );
}
