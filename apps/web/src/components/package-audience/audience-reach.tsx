// SPDX-License-Identifier: Apache-2.0

// « Accès » on the shared reach editor: the offer's personal axis, the team axis and, per team
// space, the checkbox with the note that says what the tick cannot (waiting for members, removed
// on save, locked, what an agent misses).

import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { HereBadge } from "../here-badge";
import { ReachEditor } from "../reach-editor";
import { spaceLabel } from "../../lib/space-label";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import { runs, type AudiencePlan, type AudienceSpaceRow } from "../../lib/audience-spaces";
import {
  PERSONAL_SPACES,
  PERSONAL_SPACES_KEYS,
  type PersonalSpacesChoice,
} from "../../lib/org-offer-change";

export function AudienceReach({
  plan,
  type,
  name,
  disabled,
  offerEditable,
  hint,
  onPersonalChange,
  onAllChange,
  onToggle,
  onMarkRemoval,
}: {
  plan: Pick<
    AudiencePlan,
    "rows" | "chosen" | "allTeams" | "switchedOff" | "offerShown" | "offerOnly" | "warnings"
  >;
  /** The package's type: its notes agree in gender with it. */
  type: PackageType;
  name: string;
  disabled?: boolean;
  /** The reader may change the offer. */
  offerEditable: boolean;
  /** A line under a space the package will run in (what an agent still misses there). */
  hint?: (spaceId: string) => string | null;
  onPersonalChange: (value: PersonalSpacesChoice) => void;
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
  const warning = (show: boolean, text: string) =>
    show && (
      <Alert size="sm" variant="warning">
        <AlertDescription>{text}</AlertDescription>
      </Alert>
    );
  const narrowing = { name, context: type };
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
              choices: PERSONAL_SPACES.map((value) => ({
                value,
                label: t(PERSONAL_SPACES_KEYS[value].label),
              })),
              value: plan.chosen.personal_spaces,
              onChange: onPersonalChange,
              help: t(PERSONAL_SPACES_KEYS[plan.chosen.personal_spaces].help, { context: type }),
              disabled: disabled || !offerEditable,
              blocked: plan.offerOnly
                ? { choice: "none", reason: t("audience.personal.activationNeedsOffer") }
                : undefined,
              note: warning(
                plan.warnings.personal,
                t("audience.personal.narrowWarning", narrowing),
              ),
              testId: "audience-personal",
            }
          : undefined
      }
      team={{
        title: t("reach.team.title"),
        all: plan.allTeams,
        onAllChange: plan.offerShown && offerEditable ? onAllChange : undefined,
        allHelp,
        disabled,
        onToggle,
        note: warning(plan.warnings.teams, t("audience.teams.narrowWarning", narrowing)),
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
