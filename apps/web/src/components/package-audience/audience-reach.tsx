// SPDX-License-Identifier: Apache-2.0

// « Accès » on the shared reach editor: the offer's personal axis, the team axis and, per team
// space, the checkbox with the note that says what the tick cannot (waiting for members, removed
// on save, locked, what an agent misses).

import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import { Button } from "@appstrate/ui/components/button";
import { HereBadge } from "../here-badge";
import { ReachEditor } from "../reach-editor";
import { spaceLabel } from "../../lib/space-label";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import { runs, type AudiencePlan, type AudienceSpaceRow } from "../../lib/audience-spaces";

export function AudienceReach({
  plan,
  type,
  disabled,
  offerEditable,
  hint,
  onPersonalChange,
  onAllChange,
  onToggle,
  onMarkRemoval,
}: {
  plan: Pick<AudiencePlan, "rows" | "chosen" | "switchedOff" | "offerShown" | "offerOnly">;
  /** The package's type: its notes agree in gender with it. */
  type: PackageType;
  disabled?: boolean;
  /** The reader may change the offer. */
  offerEditable: boolean;
  /** A line under a space the package will run in (what an agent still misses there). */
  hint?: (spaceId: string) => string | null;
  onPersonalChange: (all: boolean) => void;
  onAllChange: (all: boolean) => void;
  onToggle: (spaceId: string, active: boolean) => void;
  /** Marks (`true`) or unmarks a removable placement for removal at save. */
  onMarkRemoval: (spaceId: string, marked: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const noteOf = (row: AudienceSpaceRow) => {
    const refusal = row.refusal ? t(ACTIVATION_REFUSAL_KEY[row.refusal], { ns: "common" }) : null;
    if (row.after === "awaitingMembers") return t("audience.space.awaitingMembers");
    if (row.write === "remove") return t("audience.space.removedOnSave", { context: type });
    return refusal ?? (runs(row.after) ? (hint?.(row.id) ?? null) : null);
  };
  const allHelp = [
    t("audience.teams.allSummary", { context: type }),
    plan.switchedOff > 0 &&
      t("audience.teams.switchedOff", { count: plan.switchedOff, context: type }),
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <ReachEditor
      personal={
        plan.offerShown
          ? {
              title: t("reach.personal.title"),
              label: t("reach.personal.label"),
              value: plan.chosen.all_personal_spaces,
              onChange: offerEditable && !disabled ? onPersonalChange : undefined,
              help: t("audience.personal.all.help", { context: type }),
              blocked: plan.offerOnly
                ? { reason: t("audience.personal.activationNeedsOffer") }
                : undefined,
              testId: "audience-personal",
            }
          : undefined
      }
      team={{
        title: t("reach.team.title"),
        // Where the axis stands, for a reader who cannot move it too.
        all: plan.offerShown && plan.chosen.all_team_spaces,
        onAllChange: plan.offerShown && offerEditable ? onAllChange : undefined,
        allHelp,
        // The axis covers every team space: what stays to decide is where it is switched on.
        rowsUnderAll: plan.rows.some((row) => row.verb !== null),
        disabled,
        onToggle,
        testId: "audience-space",
        rows: plan.rows.map((row) => {
          const removing = row.write === "remove";
          return {
            space: row,
            checked: row.checked,
            disabled: !row.verb || removing,
            marker: row.here && <HereBadge />,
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
        }),
      }}
    />
  );
}
