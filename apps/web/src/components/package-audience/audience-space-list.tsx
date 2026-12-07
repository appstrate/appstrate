// SPDX-License-Identifier: Apache-2.0

// The team spaces of « Accès »: every one through the offer, or a checkbox per space with the note
// that says what the tick cannot (waiting for members, removed on save, locked, what an agent
// misses).

import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import { Button } from "@appstrate/ui/components/button";
import { TeamSpacesPicker } from "../team-spaces-picker";
import { spaceLabel } from "../../lib/space-label";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import { runs, type AudiencePlan, type AudienceSpaceRow } from "../../lib/audience-spaces";

export function AudienceSpaceList({
  plan,
  type,
  disabled,
  hint,
  onToggle,
  onMarkRemoval,
  onAllChange,
}: {
  plan: Pick<AudiencePlan, "rows" | "allTeams" | "switchedOff">;
  /** The package's type: its notes agree in gender with it. */
  type: PackageType;
  disabled?: boolean;
  /** A line under a space the package will run in (what an agent still misses there). */
  hint?: (spaceId: string) => string | null;
  onToggle: (spaceId: string, active: boolean) => void;
  /** Marks (`true`) or unmarks a removable placement for removal at save. */
  onMarkRemoval: (spaceId: string, marked: boolean) => void;
  /** Absent for a reader who may not change the offer. */
  onAllChange?: (all: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  // The list gives way to this sentence while the offer reaches every team space.
  const allSummary = [
    t("audience.teams.allSummary", { context: type }),
    plan.switchedOff > 0 &&
      t("audience.teams.switchedOff", { count: plan.switchedOff, context: type }),
  ]
    .filter(Boolean)
    .join(" ");
  const noteOf = (row: AudienceSpaceRow) => {
    const refusal = row.refusal ? t(ACTIVATION_REFUSAL_KEY[row.refusal], { ns: "common" }) : null;
    if (row.after === "awaitingMembers") return t("audience.space.awaitingMembers");
    if (row.write === "remove") return t("audience.space.removedOnSave", { context: type });
    return refusal ?? (runs(row.after) ? (hint?.(row.id) ?? null) : null);
  };
  return (
    <TeamSpacesPicker
      testId="audience-space"
      all={plan.allTeams}
      onAllChange={onAllChange}
      allSummary={allSummary}
      disabled={disabled}
      onToggle={onToggle}
      rows={plan.rows.map((row) => {
        const removing = row.write === "remove";
        return {
          space: row,
          checked: row.checked,
          disabled: !row.verb || removing,
          marker: row.here && (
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
