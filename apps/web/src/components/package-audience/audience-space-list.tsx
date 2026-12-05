// SPDX-License-Identifier: Apache-2.0

/**
 * The team spaces of « Qui peut utiliser » (`TeamSpacesPicker`): every one through the offer, or
 * one checkbox per space, ticked where the package will run (or, for a space the reader may only
 * place it in, be placed) once the dialog is saved, with the state that tick leaves and, where the
 * reader may not change it, why. A placement left off that the reader may take away offers
 * « Retirer », undone by « Annuler » until the save. Personal spaces are never listed: the offer
 * alone reaches them.
 */

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { TeamSpacesPicker } from "../team-spaces-picker";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import type { AudienceSpaceRow } from "../../lib/audience-spaces";

export function AudienceSpaceList({
  rows,
  hereSpaceId,
  disabled,
  hint,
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
  const stateOf = (row: AudienceSpaceRow) => {
    // Ticked where the reader may only place it: its members switch it on.
    if (row.active && !row.projected && row.verb === "share") {
      return t("audience.space.awaitingMembers");
    }
    if (row.removing) return t("catalogue.sheet.absent");
    // Kept by its tick, as the space left it: switched off.
    if (row.keptOff) return t("catalogue.filter.inactive");
    const base = row.active
      ? row.viaOffer
        ? t("catalogue.sheet.viaOrganization")
        : t("catalogue.filter.active")
      : row.placed
        ? [
            t("catalogue.filter.inactive"),
            row.sharedBy && t("catalogue.sheet.sharedBy", { name: row.sharedBy }),
          ]
            .filter(Boolean)
            .join(" · ")
        : t("catalogue.sheet.absent");
    return row.home ? t("catalogue.sheet.atHome", { state: base }) : base;
  };
  const noteOf = (row: AudienceSpaceRow) =>
    row.verb === "none" && row.refusal
      ? t(ACTIVATION_REFUSAL_KEY[row.refusal], { ns: "common" })
      : row.active && !row.keptOff
        ? (hint?.(row.id) ?? null)
        : null;
  return (
    <TeamSpacesPicker
      testId="audience-space"
      all={all}
      onAllChange={onAllChange}
      allSummary={allSummary}
      disabled={disabled}
      onToggle={onToggle}
      rows={rows.map((row) => {
        const note = noteOf(row);
        return {
          space: row,
          checked: row.active,
          disabled: row.verb === "none",
          marker: row.id === hereSpaceId && (
            <span className="bg-primary/15 text-primary rounded px-1 text-[10px] leading-4 font-medium">
              {t("catalogue.here")}
            </span>
          ),
          description: (
            <>
              <span className="block">{stateOf(row)}</span>
              {note && <span className="mt-1 block">{note}</span>}
            </>
          ),
          action: row.removable && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-muted-foreground h-7 shrink-0 px-2 text-xs"
              disabled={disabled}
              aria-label={t(row.removing ? "audience.space.undoRemoval" : "catalogue.revokeFrom", {
                space: row.name,
              })}
              data-testid={`audience-remove-${row.id}`}
              onClick={() => onMarkRemoval(row.id, !row.removing)}
            >
              {t(row.removing ? "btn.cancel" : "btn.remove", { ns: "common" })}
            </Button>
          ),
        };
      })}
    />
  );
}
