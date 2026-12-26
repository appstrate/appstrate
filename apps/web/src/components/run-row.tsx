// SPDX-License-Identifier: Apache-2.0

import { useId } from "react";
import { Link } from "react-router";
import type { AgentListItem, EnrichedRun } from "@appstrate/shared-types";
import { cn } from "@appstrate/ui/cn";
import { RunStatusBadge } from "./status-badge";
import { PreviousTurnLine } from "./previous-turn-line";
import { RunIdentity } from "./run-identity";
import { useRunPageHref } from "../hooks/use-run-page-href";
import { heldConversation, isLineUnread } from "../lib/run-conversation";
import { runReference } from "../lib/run-title";
import { SpaceNameOf, SpaceTilesOf } from "./space-name";

/**
 * A run as a dense list row on the dashboard, where runs are listed outside a table: its identity
 * (`RunIdentity`, the runs table's « Run » column), then the run's space in a list spanning spaces
 * (the runs table's « Espace » cell), the run it continues unless the line stands for their
 * conversation, then its status.
 * The whole row opens the run when it still has an agent to live under and its page opens for the
 * reader: its link covers the row, under the one to the run it continues.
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
  const href = useRunPageHref(run);
  const statusId = useId();
  const named = (
    <>
      <RunIdentity run={run} agent={{ name: agentName, identity: agent }} />
      {spanning && <RowSpaceName spaceId={run.spaceId} />}
    </>
  );
  return (
    <div
      className={cn(
        "@container relative flex min-h-16 items-center gap-3 px-4 py-3",
        href && "hover:bg-muted/50 transition-colors",
      )}
    >
      {href ? (
        <Link
          to={href}
          state={{ runNumber: run.runNumber }}
          aria-describedby={statusId}
          className="focus-visible:after:ring-ring flex min-w-0 flex-1 items-center gap-3 outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-inset"
        >
          {named}
        </Link>
      ) : (
        named
      )}
      {!heldConversation(run) && (
        <PreviousTurnLine run={run} name={runReference(agentName, run)} compact />
      )}
      {/* Over the link's cover, whose click it would take. */}
      <span id={statusId} className="pointer-events-none contents">
        <RunStatusBadge status={run.status} compact unread={isLineUnread(run)} />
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
