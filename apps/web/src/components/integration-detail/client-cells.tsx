// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Badge, type BadgeProps } from "@appstrate/ui/components/badge";
import { InfoTip } from "@appstrate/ui/components/info-tip";
import { CellEmpty, CellText } from "../table-cells";
import { SkeletonLine } from "../skeleton-line";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import type { IntegrationClient } from "../../hooks/use-integrations";
import { formatDateField } from "../../lib/format-date";
import {
  clientDisplayName,
  type ClientRow,
  type DefaultBadge,
} from "../../lib/integration-clients";
import { reachSummaryText } from "../../lib/reach-summary";

/** One badge of a client, its hint beside it; too long for the column, it ends in an ellipsis. */
function ClientBadge({
  variant,
  label,
  hint,
  testId,
}: {
  variant: BadgeProps["variant"];
  label: string;
  hint?: ReactNode;
  testId?: string;
}) {
  return (
    <div className="flex max-w-full min-w-0 items-center gap-1">
      <Badge variant={variant} className="relative z-10 min-w-0" title={label} data-testid={testId}>
        <span className="truncate">{label}</span>
      </Badge>
      {hint && <InfoTip>{hint}</InfoTip>}
    </div>
  );
}

/** The client's name, then what sets it apart or asks for care, on a second line when anything does. */
export function ClientCell({ client }: { client: IntegrationClient }) {
  const { t } = useTranslation("settings");
  const name = clientDisplayName(client);
  // The refresh stopped for a changed server is no provider's refusal: `server_changed` tells it,
  // for as long as it is true.
  const refusal =
    client.server_changed || client.last_refresh_error === "oauth_client_server_changed"
      ? null
      : client.last_refresh_error;
  const adopted = client.system_client_ref !== null;
  return (
    <div className="min-w-0">
      <CellText title={name} className="text-sm">
        {name}
      </CellText>
      {(adopted || !client.available || client.server_changed || refusal !== null) && (
        <div
          className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
          data-slot="client-badges"
        >
          {adopted && (
            <ClientBadge variant="secondary" label={t("integration.clients.platformBadge")} />
          )}
          {!client.available && (
            <ClientBadge
              variant="failed"
              label={t("integration.clients.unavailable")}
              hint={t("integration.clients.unavailableHint")}
              testId={`oauth-client-unavailable-${client.client_ref}`}
            />
          )}
          {client.server_changed && (
            <ClientBadge
              variant="warning"
              label={t("integration.clients.serverChanged")}
              hint={t("integration.clients.serverChangedHint")}
              testId={`oauth-client-server-changed-${client.client_ref}`}
            />
          )}
          {refusal !== null && (
            <ClientBadge
              variant="warning"
              label={t("integration.clients.refreshError", { code: refusal })}
              hint={t("integration.clients.refreshErrorHint", {
                code: refusal,
                date: formatDateField(client.last_refresh_error_at, "datetime"),
              })}
              testId={`oauth-client-refresh-error-${client.client_ref}`}
            />
          )}
        </div>
      )}
    </div>
  );
}

/** A space's badge in the « Par défaut dans » column; the working space's carries the success tint. */
function SpaceDefaultBadge({ spaceId, working }: { spaceId: string; working: boolean }) {
  const label = useSpaceLabelOf()(spaceId);
  if (!label) return null;
  return (
    <Badge variant={working ? "success" : "secondary"} className="max-w-full truncate">
      {label}
    </Badge>
  );
}

export function DefaultInCell({
  badges,
  clientRef,
}: {
  badges: DefaultBadge[];
  clientRef: string;
}) {
  const { t } = useTranslation("settings");
  if (badges.length === 0) return <CellEmpty />;
  return (
    <span
      className="flex min-w-0 flex-wrap items-center gap-1"
      data-testid={`oauth-client-default-in-${clientRef}`}
    >
      {badges.map((badge) =>
        badge.kind === "org" ? (
          <Badge key="org" variant="secondary">
            {t("source.org")}
          </Badge>
        ) : (
          <SpaceDefaultBadge key={badge.spaceId} spaceId={badge.spaceId} working={badge.working} />
        ),
      )}
    </span>
  );
}

/**
 * Where the client serves: the one summary of `reach-summary`, or its source when the platform
 * provides it. With an empty access it serves its integration's home alone, or nowhere when the
 * integration has none (a platform integration); a skeleton while that is not known yet.
 */
export function AccessCell({ row, homed }: { row: ClientRow; homed: boolean | undefined }) {
  const { t } = useTranslation("settings");
  const whenEmpty =
    homed === undefined
      ? ""
      : t(homed ? "integration.clients.reach.homeOnly" : "integration.clients.reach.none");
  const text = row.client.auto_provisioned
    ? t("source.autoProvisioned")
    : reachSummaryText(t, row.client.access, whenEmpty);
  return (
    <span className="min-w-0" data-testid={`oauth-client-access-${row.client.client_ref}`}>
      {text ? <CellText title={text}>{text}</CellText> : <SkeletonLine className="w-24 text-sm" />}
    </span>
  );
}

/** The connections the client minted, in the whole organization. */
export function ConnectionsCell({ row }: { row: ClientRow }) {
  const { t } = useTranslation("settings");
  return (
    <span
      className="text-muted-foreground text-xs tabular-nums"
      data-testid={`oauth-client-connections-${row.client.client_ref}`}
    >
      {t("integration.clients.connectionsInOrg", { count: row.client.connection_count })}
    </span>
  );
}
