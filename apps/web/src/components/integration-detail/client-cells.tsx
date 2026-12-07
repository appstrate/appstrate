// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { CellEmpty, CellText } from "../table-cells";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { accessSummary, type ClientRow, type DefaultBadge } from "../../lib/integration-clients";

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

/** The space a client lives in; one the reader's listing does not resolve (a member's personal space) is said so. */
export function OwnerCell({ row }: { row: ClientRow }) {
  const { t } = useTranslation("settings");
  const label = useSpaceLabelOf()(row.client.home_space_id);
  return (
    <span className="min-w-0" data-testid={`oauth-client-owner-${row.client.client_ref}`}>
      <CellText title={label ?? undefined} className="text-sm">
        {label ?? t("integration.clients.owner.hidden")}
      </CellText>
    </span>
  );
}

/** Where the client serves: « Tous les espaces », its home alone, or the axes and chosen spaces. */
export function AccessCell({ row }: { row: ClientRow }) {
  const { t } = useTranslation("settings");
  const summary = accessSummary(row.client);
  const text = row.client.auto_provisioned
    ? t("source.autoProvisioned")
    : summary.kind === "everywhere"
      ? t("integration.clients.access.everywhere")
      : summary.kind === "home"
        ? t("integration.clients.access.home")
        : [
            summary.personal ? t("integration.clients.access.personal") : null,
            summary.allTeams
              ? t("integration.clients.access.allTeams")
              : summary.teamCount > 0
                ? t("integration.clients.access.teams", { count: summary.teamCount })
                : null,
          ]
            .filter(Boolean)
            .join(" · ");
  return (
    <span className="min-w-0" data-testid={`oauth-client-access-${row.client.client_ref}`}>
      <CellText title={text}>{text}</CellText>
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
