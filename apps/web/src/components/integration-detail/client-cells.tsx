// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { CellEmpty } from "../table-cells";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import { useCurrentSpaceId } from "../../hooks/use-current-space";
import type { ClientRow, DefaultBadge } from "../../lib/integration-clients";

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

/** « 3 connexions dans l'organisation » for a row the org list counts, « 2 connexions dans <espace> » otherwise. */
export function ConnectionsCell({ row }: { row: ClientRow }) {
  const { t } = useTranslation("settings");
  const spaceName = useSpaceLabelOf()(useCurrentSpaceId());
  const text = row.inOrgList
    ? t("integration.clients.connectionsInOrg", { count: row.connectionCount })
    : t("integration.clients.connectionsInSpace", {
        count: row.connectionCount,
        space: spaceName ?? t("integration.clients.thisSpace"),
      });
  return (
    <span
      className="text-muted-foreground text-xs tabular-nums"
      data-testid={`oauth-client-connections-${row.client.client_ref}`}
    >
      {text}
    </span>
  );
}
