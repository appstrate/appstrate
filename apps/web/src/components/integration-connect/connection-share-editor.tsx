// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronsUpDown } from "lucide-react";
import type { ConnectionScope } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { ReachEditor, type TeamSpace } from "../reach-editor";
import { reachSummary, reachSummaryText } from "../../lib/reach-summary";

/**
 * The spaces a connection is shared into. Which controls show is decided by the caller from the
 * row's `allowed_actions`; the editor only renders them and reports the space to share or withdraw.
 */
export function ConnectionShareEditor({
  connectionId,
  scope,
  rowSpaceId,
  hereSpaceId,
  targets,
  sharedSpaceIds,
  sharedHere,
  canShare,
  canUnshareHere,
  lockHint,
  pending,
  onShare,
  canShareAllTeamSpaces,
  allTeamSpaces,
  onShareAllTeamSpacesChange,
  onUnshare,
  spaceNameOf,
}: {
  connectionId: string;
  scope: ConnectionScope;
  /** The one space a space-scoped row lives in; its share toggle targets that space. */
  rowSpaceId: string | null;
  /** The space the request is made from: the target of a governor's withdrawal. */
  hereSpaceId: string | null;
  /** Spaces offered in the picker: listed ones draw their tile. */
  targets: readonly TeamSpace[];
  /** The owner's full set of shared spaces; empty for anyone else. */
  sharedSpaceIds: string[];
  /** Whether the connection is shared into `hereSpaceId`. */
  sharedHere: boolean;
  canShare: boolean;
  canUnshareHere: boolean;
  /** Why a governor's withdrawal here is refused; the owner's edits ignore it. */
  lockHint: string | null;
  pending: boolean;
  onShare: (spaceId: string) => void;
  canShareAllTeamSpaces: boolean;
  allTeamSpaces: boolean;
  onShareAllTeamSpacesChange: (enabled: boolean) => void;
  onUnshare: (spaceId: string) => void;
  /** In « Tous les espaces », where « cet espace » is no space on screen: the spaces are named. */
  spaceNameOf?: (spaceId: string | null) => string | undefined;
}) {
  const { t } = useTranslation("settings");
  const named = (plain: string, naming: string, spaceId: string | null) => {
    const space = spaceNameOf?.(spaceId);
    return space ? t(naming, { space }) : t(plain);
  };
  const [open, setOpen] = useState(false);

  if (canShare && scope === "space") {
    if (!targets.some((space) => space.id === rowSpaceId))
      return (
        <span className="text-muted-foreground text-xs">
          {t("integration.connection.share.none")}
        </span>
      );
    return (
      <label
        className="flex items-center gap-1.5 text-xs"
        title={named(
          "integration.connection.share.thisSpaceHelp",
          "integration.connection.share.thisSpaceHelpIn",
          rowSpaceId,
        )}
      >
        <Checkbox
          checked={!!rowSpaceId && sharedSpaceIds.includes(rowSpaceId)}
          disabled={pending || !rowSpaceId}
          onCheckedChange={(checked) => {
            if (!rowSpaceId) return;
            if (checked === true) onShare(rowSpaceId);
            else onUnshare(rowSpaceId);
          }}
          data-testid={`share-toggle-${connectionId}`}
        />
        {named(
          "integration.connection.share.thisSpace",
          "integration.connection.share.thisSpaceIn",
          rowSpaceId,
        )}
      </label>
    );
  }

  if (canShare) {
    const names = targets.filter((s) => sharedSpaceIds.includes(s.id)).map((s) => s.name);
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Button
              variant="outline"
              size="sm"
              className="h-7 max-w-full min-w-0 justify-between gap-1 px-1.5 text-xs font-normal"
              disabled={pending}
              title={names.join(", ") || t("integration.connection.share.help")}
              data-testid={`share-editor-${connectionId}`}
            />
          }
        >
          <span className="truncate">
            {reachSummaryText(
              t,
              reachSummary(
                { personal_spaces: "none", all_team_spaces: allTeamSpaces },
                sharedSpaceIds,
                null,
              ),
              t("integration.connection.share.none"),
            )}
          </span>
          <ChevronsUpDown className="shrink-0 opacity-50" />
        </PopoverTrigger>
        <PopoverContent className="flex w-80 flex-col gap-3 p-3" align="start">
          <p className="text-muted-foreground text-xs">{t("integration.connection.share.help")}</p>
          <ReachEditor
            team={{
              all: allTeamSpaces,
              onAllChange: canShareAllTeamSpaces ? onShareAllTeamSpacesChange : undefined,
              allHelp: t("integration.connection.share.allSummary"),
              // Each change is saved as it is made: opening to every team space is asked first.
              confirmAll: true,
              rows: targets.map((space) => ({ space, checked: sharedSpaceIds.includes(space.id) })),
              onToggle: (spaceId, checked) => (checked ? onShare(spaceId) : onUnshare(spaceId)),
              disabled: pending,
              testId: `share-target-${connectionId}`,
            }}
          />
        </PopoverContent>
      </Popover>
    );
  }

  if (canUnshareHere && hereSpaceId) {
    return (
      <DisabledReasonTooltip reason={lockHint}>
        <Button
          variant="outline"
          size="sm"
          className="h-7 text-xs"
          disabled={pending || !!lockHint}
          title={
            lockHint
              ? undefined
              : named(
                  "integration.connection.share.removeHereHelp",
                  "integration.connection.share.removeHereHelpIn",
                  hereSpaceId,
                )
          }
          onClick={() => onUnshare(hereSpaceId)}
          data-testid={`share-remove-here-${connectionId}`}
        >
          {named(
            "integration.connection.share.removeHere",
            "integration.connection.share.removeHereIn",
            hereSpaceId,
          )}
        </Button>
      </DisabledReasonTooltip>
    );
  }

  return (
    <span className="text-muted-foreground text-xs">
      {sharedHere
        ? named(
            "integration.connection.share.sharedHere",
            "integration.connection.share.sharedHereIn",
            hereSpaceId,
          )
        : "—"}
    </span>
  );
}
