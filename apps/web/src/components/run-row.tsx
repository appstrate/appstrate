// SPDX-License-Identifier: Apache-2.0

import { Link, useNavigate } from "react-router";
import type { AgentListItem, EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { handOver } from "@appstrate/ui/row-click";
import { RunStatusMark } from "./status-badge";
import { RunIdentity } from "./run-identity";
import { useRunLineLink } from "../hooks/use-run-page-href";
import { shownRunStatus } from "../lib/shown-run-status";
import { SpaceNameOf, SpaceTilesOf } from "./space-name";

/**
 * A run as a dense list row on the dashboard, where runs are listed outside a table: its identity
 * (`RunIdentity`, the runs table's « Run » column), then the run's space in a list spanning spaces
 * (the runs table's « Espace » cell), then its status, the icon alone as in the table.
 * The whole row opens what the line stands for (`useRunLineLink`), when that page opens for the
 * reader, but for the mark of the run it continues, a link of its own. As in `DataTable`: a cover
 * link, a named one on the identity, and what is raised above them hands its click over.
 */
export function RunRow({
  run,
  agentName,
  agent,
  spanning = false,
}: {
  run: EnrichedRun;
  agentName: string;
  /** The run's agent, for its identity tile. */
  agent?: Pick<AgentListItem, "icon" | "color">;
  /** « Tous les espaces »: the row names its run's space. */
  spanning?: boolean;
}) {
  const navigate = useNavigate();
  const href = useRunLineLink()(run);
  const state = { runNumber: run.runNumber };
  const link = href ? { to: href, state } : undefined;
  return (
    <div
      className={cn(
        // `--tile-ring`: the row's ground, which the unread dot rings itself in.
        "@container relative flex min-h-16 items-center gap-3 px-4 py-3 [--tile-ring:var(--color-card)]",
        href &&
          "hover:bg-muted/50 cursor-pointer transition-colors hover:[--tile-ring:color-mix(in_oklab,var(--color-muted)_50%,var(--color-card))]",
      )}
      onClick={href ? (e) => handOver(e, () => navigate(href, { state })) : undefined}
    >
      {link && <Link {...link} tabIndex={-1} aria-hidden className="absolute inset-0" />}
      <RunIdentity run={run} agent={{ name: agentName, identity: agent }} link={link} />
      {spanning && <RowSpaceName spaceId={run.spaceId} />}
      {/* Raised over the link's cover for its word on hover. */}
      <span className="relative z-10 shrink-0">
        <RunStatusMark status={shownRunStatus(run)} unread={run.unread} />
      </span>
    </div>
  );
}

/**
 * The space of a row in a list spanning spaces, between its identity and its status: the runs
 * table's « Espace » cell, given at most a third of the row's link so the identity keeps the rest. Its
 * tile alone in a container under 32rem.
 */
export function RowSpaceName({ spaceId }: { spaceId: string | undefined }) {
  return (
    <>
      <SpaceNameOf
        spaceId={spaceId}
        className="text-muted-foreground max-w-[33%] shrink @max-lg:hidden"
      />
      <RowSpaceTile spaceId={spaceId} className="hidden @max-lg:flex" />
    </>
  );
}

/** The space of a row with no room for its name: its tile, named on hover and to a screen reader. */
export function RowSpaceTile({
  spaceId,
  className,
}: {
  spaceId: string | undefined;
  className?: string;
}) {
  return (
    <SpaceTilesOf
      spaceIds={spaceId ? [spaceId] : []}
      tilesOnly
      interactive={false}
      className={cn("shrink-0", className)}
    />
  );
}
