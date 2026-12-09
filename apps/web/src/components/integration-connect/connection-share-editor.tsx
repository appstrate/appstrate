// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ChevronsUpDown } from "lucide-react";
import type { ConnectionScope } from "@appstrate/shared-types";
import { Button } from "@appstrate/ui/components/button";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@appstrate/ui/components/popover";
import { DisabledReasonTooltip } from "../disabled-reason-tooltip";
import { ReachEditor } from "../reach-editor";
import type { TeamSpace } from "../../lib/team-space";
import { reachSummaryText } from "../../lib/reach-summary";
import { useNarrowingGate } from "../../hooks/use-narrowing-gate";
import { useConnectionAudience } from "../../hooks/use-integrations";
import {
  audienceCountText,
  audienceLeaving,
  audienceLeavingText,
  reachedAudience,
  ROW_NAMES,
  spaceAudienceText,
  spaceSummary,
  type ConnectionAudience,
} from "../../lib/connection-audience";
import { AudienceLine, AudienceStack } from "./connection-audience";
import {
  accessAfterMode,
  accessAfterToggle,
  chosenSpaceRow,
  reachMode,
  sameAccess,
  type TeamReachAccess,
} from "../../lib/reach-axes";

/**
 * The spaces a connection is shared into. Which controls show is decided by the caller from the
 * row's `allowed_actions`; the editor only renders them and reports the space to share or withdraw,
 * or, from the owner's popover, the whole access to save (confirmed first when it narrows). The
 * owner sees the people the access hands the connection to (`GET …/audience`, read through
 * `audienceDoor` once the popover opens or while the connection is shared anywhere).
 */
export function ConnectionShareEditor({
  connectionId,
  scope,
  rowSpaceId,
  hereSpaceId,
  targets,
  shareableSpaceIds,
  sharedSpaceIds,
  sharedHere,
  canShare,
  canUnshareHere,
  lockHint,
  pending,
  onShare,
  canShareAllTeamSpaces,
  access,
  onAccessChange,
  onUnshare,
  spaceNameOf,
  audienceDoor,
}: {
  connectionId: string;
  scope: ConnectionScope;
  /** The one space a space-scoped row lives in; its share toggle targets that space. */
  rowSpaceId: string | null;
  /** The space the request is made from: the target of a governor's withdrawal. */
  hereSpaceId: string | null;
  /** Spaces offered in the picker: listed ones draw their tile. */
  targets: readonly TeamSpace[];
  /** The targets the server lets the owner share into now (`shareable_spaces`). */
  shareableSpaceIds: readonly string[];
  /** Every space the owner's connection reaches, the team axis included; empty for anyone else. */
  sharedSpaceIds: string[];
  /** Whether the connection is shared into `hereSpaceId`. */
  sharedHere: boolean;
  canShare: boolean;
  canUnshareHere: boolean;
  /** Why a governor's withdrawal here is refused; the owner's edits ignore it. */
  lockHint: string | null;
  pending: boolean;
  /** Shares the one space of a space-scoped row. */
  onShare: (spaceId: string) => void;
  canShareAllTeamSpaces: boolean;
  /** The owner's stored access; what anyone else is given is never read. */
  access: TeamReachAccess;
  /** Saves the whole access the picker now states (`PUT …/access`); a refusal rejects. */
  onAccessChange: (next: TeamReachAccess) => Promise<unknown>;
  onUnshare: (spaceId: string) => void;
  /** In « Tous les espaces », where « cet espace » is no space on screen: the spaces are named. */
  spaceNameOf?: (spaceId: string | null) => string | undefined;
  /** Where the owner reads the audience from: a space's door (`packageId` set) or the account's. */
  audienceDoor: { packageId?: string; orgId: string | null; spaceId: string | null };
}) {
  const { t, i18n } = useTranslation("settings");
  const named = (plain: string, naming: string, spaceId: string | null) => {
    const space = spaceNameOf?.(spaceId);
    return space ? t(naming, { space }) : t(plain);
  };
  const [open, setOpen] = useState(false);
  // `null`: the popover shows what is stored. Reset each time it opens.
  const [draft, setDraft] = useState<TeamReachAccess | null>(null);
  const ownerPopover = canShare && scope !== "space";
  const sharedAnywhere = access.all_team_spaces || access.space_ids.length > 0;
  const { data: audience } = useConnectionAudience(
    connectionId,
    audienceDoor,
    ownerPopover && (open || sharedAnywhere),
  );
  const lng = i18n.resolvedLanguage ?? i18n.language;
  const gate = useNarrowingGate(
    access,
    targets,
    // A refusal keeps the popover and its draft open, as the client and package dialogs do.
    async (next: TeamReachAccess) => {
      await onAccessChange(next);
      setOpen(false);
    },
    {
      consequence: t("integration.connection.share.narrowing"),
      // Who loses it, not only where: a person still reached through another space keeps it.
      noteOf: (next) =>
        audience ? audienceLeavingText(t, lng, audienceLeaving(audience, access, next)) : null,
      draft: draft ?? access,
    },
  );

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
    const stored = audience ? reachedAudience(audience, access) : null;
    return (
      <>
        <Popover
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (next) {
              setDraft(null);
            }
          }}
        >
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
            {/* « Toute l'organisation » is said in words alone, the popover draws its faces: a
                fixed-width cell holds two faces and a count, not the faces and that sentence. */}
            {stored && !stored.wholeOrg && (
              <AudienceStack summary={stored} max={2} testId={`share-audience-${connectionId}`} />
            )}
            <span className="truncate">
              {stored
                ? audienceCountText(t, stored, t("integration.connection.share.none"))
                : reachSummaryText(t, access, t("integration.connection.share.none"))}
            </span>
            <ChevronsUpDown className="shrink-0 opacity-50" />
          </PopoverTrigger>
          <PopoverContent className="flex w-80 flex-col gap-3 p-3" align="start">
            <ConnectionAccessForm
              connectionId={connectionId}
              stored={access}
              draft={draft ?? access}
              onDraftChange={setDraft}
              targets={targets}
              shareableSpaceIds={shareableSpaceIds}
              canShareAllTeamSpaces={canShareAllTeamSpaces}
              pending={pending}
              error={gate.error}
              onSave={gate.request}
              audience={audience}
            />
          </PopoverContent>
        </Popover>
        {gate.confirm}
      </>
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

/**
 * The owner's popover body: the draft on the reach editor, then « Enregistrer », which hands the
 * whole access to `onSave`: « Vous uniquement », « Toute l'organisation » (every team space, the
 * axis only an organization administrator turns on for an org-scoped connection) or « Espaces
 * choisis ». Leaving the axis for the chosen spaces ticks the stored choices and the team spaces the
 * owner may share into; a space it may not share into and does not hold stays unticked and
 * disabled. The caller holds the draft.
 */
export function ConnectionAccessForm({
  connectionId,
  stored,
  draft,
  onDraftChange,
  targets,
  shareableSpaceIds,
  canShareAllTeamSpaces,
  pending,
  error,
  onSave,
  audience,
}: {
  connectionId: string;
  stored: TeamReachAccess;
  draft: TeamReachAccess;
  onDraftChange: (next: TeamReachAccess) => void;
  targets: readonly TeamSpace[];
  shareableSpaceIds: readonly string[];
  canShareAllTeamSpaces: boolean;
  pending: boolean;
  /** The server's refusal of the last save, shown beneath the picker. */
  error?: string | null;
  onSave: (next: TeamReachAccess) => void;
  /** The people each space holds; absent while it is read, when the form says nothing of them. */
  audience?: ConnectionAudience;
}) {
  const { t, i18n } = useTranslation(["settings", "common"]);
  const lng = i18n.resolvedLanguage ?? i18n.language;
  // Leaving a stored axis takes no right: coming back to it restores what is stored.
  const allLocked = !canShareAllTeamSpaces && !stored.all_team_spaces;
  // A stored share stays editable: withdrawing it, or keeping it, adds nothing.
  const refusedOf = (spaceId: string) =>
    !shareableSpaceIds.includes(spaceId) && !stored.space_ids.includes(spaceId);
  return (
    <>
      <p className="text-muted-foreground text-xs">{t("integration.connection.share.help")}</p>
      <ReachEditor
        team={{
          modes: {
            value: reachMode(draft),
            onChange: (mode) =>
              onDraftChange(accessAfterMode(draft, stored, mode, shareableSpaceIds)),
            own: { label: t("integration.connection.share.none") },
            allHelp: t(
              allLocked
                ? "integration.connection.share.allReserved"
                : "integration.connection.share.allSummary",
            ),
            allLocked,
          },
          rows: targets.map((space) => {
            // Under the axis the connection is shared there whatever the owner may add.
            const refused = !draft.all_team_spaces && refusedOf(space.id);
            const people = audience?.spaces.find((entry) => entry.id === space.id);
            const lines = [
              people && (
                <span key="people" className="flex items-center gap-1.5">
                  <AudienceStack summary={spaceSummary(people)} max={ROW_NAMES} />
                  <span>{spaceAudienceText(t, lng, people)}</span>
                </span>
              ),
              refused && (
                <span key="refused">{t("integration.connection.share.notShareable")}</span>
              ),
            ].filter(Boolean);
            return {
              space,
              ...chosenSpaceRow(draft, space.id),
              ...(refused && { disabled: true }),
              ...(lines.length > 0 && {
                description: lines,
              }),
            };
          }),
          onToggle: (spaceId, checked) => onDraftChange(accessAfterToggle(draft, spaceId, checked)),
          disabled: pending,
          testId: `share-target-${connectionId}`,
        }}
      />
      {audience && (
        <AudienceLine
          summary={reachedAudience(audience, draft)}
          testId={`share-audience-line-${connectionId}`}
        />
      )}
      {error && (
        <p
          className="text-destructive text-xs"
          role="alert"
          data-testid={`share-error-${connectionId}`}
        >
          {error}
        </p>
      )}
      <Button
        type="button"
        size="sm"
        className="self-end"
        disabled={pending || sameAccess(draft, stored)}
        onClick={() => onSave(draft)}
        data-testid={`share-save-${connectionId}`}
      >
        {t("btn.save", { ns: "common" })}
      </Button>
    </>
  );
}
