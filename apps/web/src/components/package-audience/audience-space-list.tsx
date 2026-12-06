// SPDX-License-Identifier: Apache-2.0

/**
 * The team spaces of « Qui peut utiliser » (`TeamSpacesPicker`): every one through the offer, or
 * one checkbox per space, each drawn with its tile, ticked where the package will run (or wait for
 * its members) once saved. A row notes what the tick cannot say (waiting for its members, off
 * with its settings kept, removed on save), else why it is locked, else what an agent still misses
 * where it will run. Unticking switches a space off; a placement the reader may take away offers
 * « Retirer », undone by « Annuler » until the save, its checkbox locked meanwhile.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { TeamSpacesPicker } from "../team-spaces-picker";
import { spaceLabel } from "../../lib/space-label";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import type { AudienceSpaceRow } from "../../lib/audience-spaces";

export function AudienceSpaceList({
  rows,
  hereSpaceId,
  disabled,
  hint,
  feminine,
  onToggle,
  onMarkRemoval,
  all,
  onAllChange,
  allSummary,
}: {
  /** The team spaces' rows. */
  rows: readonly AudienceSpaceRow[];
  /** The working space, marked « ici ». */
  hereSpaceId: string | null;
  disabled?: boolean;
  /** A line under a space the package will run in (what an agent still misses there). */
  hint?: (spaceId: string) => string | null;
  /** The package is an integration: its notes agree in the feminine. */
  feminine?: boolean;
  onToggle: (spaceId: string, active: boolean) => void;
  /** Marks (`true`) or unmarks a removable placement for removal at save. */
  onMarkRemoval: (spaceId: string, marked: boolean) => void;
  /** The offer reaches every team space: the list gives way to `allSummary`. */
  all: boolean;
  /** Absent for a reader who may not change the offer. */
  onAllChange?: (all: boolean) => void;
  allSummary: ReactNode;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const running = (row: AudienceSpaceRow) => row.after === "active" || row.after === "viaOffer";
  const noteOf = (row: AudienceSpaceRow) => {
    const refusal =
      !row.verb && row.refusal ? t(ACTIVATION_REFUSAL_KEY[row.refusal], { ns: "common" }) : null;
    if (row.after === "awaitingMembers") return t("audience.space.awaitingMembers");
    if (row.after === "off") {
      const off = t(
        feminine ? "audience.space.switchedOff_integration" : "audience.space.switchedOff",
      );
      // Locked too: the reader still learns why.
      return refusal ? `${off} · ${refusal}` : off;
    }
    if (row.write === "remove") {
      return t(
        feminine ? "audience.space.removedOnSave_integration" : "audience.space.removedOnSave",
      );
    }
    return refusal ?? (running(row) ? (hint?.(row.id) ?? null) : null);
  };
  return (
    <TeamSpacesPicker
      testId="audience-space"
      all={all}
      onAllChange={onAllChange}
      allSummary={allSummary}
      disabled={disabled}
      onToggle={onToggle}
      rows={rows.map((row) => {
        const removing = row.write === "remove";
        return {
          space: row,
          checked: running(row) || row.after === "awaitingMembers",
          disabled: !row.verb || removing,
          marker: row.id === hereSpaceId && (
            <span className="bg-primary/15 text-primary rounded px-1 text-[10px] leading-4 font-medium">
              {t("catalogue.here")}
            </span>
          ),
          description: noteOf(row),
          action: row.removable && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-muted-foreground h-7 shrink-0 px-2 text-xs"
              disabled={disabled}
              aria-label={t(removing ? "audience.space.undoRemoval" : "catalogue.revokeFrom", {
                space: spaceLabel(row, t),
              })}
              data-testid={`audience-remove-${row.id}`}
              onClick={() => onMarkRemoval(row.id, !removing)}
            >
              {t(removing ? "btn.cancel" : "btn.remove", { ns: "common" })}
            </Button>
          ),
        };
      })}
    />
  );
}
