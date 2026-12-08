// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { Badge } from "@appstrate/ui/components/badge";
import { CellEmpty, CellText } from "../table-cells";
import { SkeletonLine } from "../skeleton-line";
import { useSpaceLabelOf } from "../../hooks/use-spaces";
import type { ClientRow, DefaultBadge } from "../../lib/integration-clients";
import { reachSummaryText } from "../../lib/reach-summary";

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
