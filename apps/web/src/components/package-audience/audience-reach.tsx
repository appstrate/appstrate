// SPDX-License-Identifier: Apache-2.0

// « Accès » on the shared reach editor: the offer's personal axis, the team spaces in three modes
// (its home alone, the whole organization, the chosen ones) and, per team space, the checkbox with the note that says what the tick cannot (waiting for members, removed
// on save, locked, what an agent misses). The home is its section's first row: who edits the
// package, and the link to the home's members.

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { PackageType } from "@appstrate/core/validation";
import { Button } from "@appstrate/ui/components/button";
import { HereBadge } from "../here-badge";
import { ReachEditor } from "../reach-editor";
import type { SpaceListed } from "../space-name";
import { spaceLabel } from "../../lib/space-label";
import { homeOwnerKind } from "../../lib/package-owner";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import {
  packageMode,
  runs,
  type AudiencePlan,
  type AudienceSpaceRow,
} from "../../lib/audience-spaces";
import type { ReachMode } from "../../lib/reach-axes";

/** The home as the reader's listing draws it. */
export type HomeListed = SpaceListed & { isDefault: boolean; access: "member" | "none" };

const WHO_EDITS: Record<
  ReturnType<typeof homeOwnerKind>,
  (t: TFunction, type: PackageType) => string
> = {
  organization: (t, context) => t("packages.homeOrg", { context }),
  team: (t, context) => t("packages.homeTeam", { context }),
  personal: (t) => t("packages.homePersonal"),
};

export function AudienceReach({
  plan,
  type,
  home,
  onManageMembers,
  disabled,
  offerEditable,
  hint,
  onPersonalChange,
  onModeChange,
  onToggle,
  onMarkRemoval,
}: {
  plan: Pick<
    AudiencePlan,
    "rows" | "chosen" | "switchedOff" | "offerShown" | "offerOnly" | "homeRuns"
  >;
  /** The package's type: its notes agree in gender with it. */
  type: PackageType;
  /** Absent when the listing lacks the home: its row, if any, then says nothing of who edits. */
  home?: HomeListed;
  /** Stands in the home space; absent when the reader cannot enter it. */
  onManageMembers?: () => void;
  disabled?: boolean;
  /** The reader may change the offer. */
  offerEditable: boolean;
  /** A line under a space the package will run in (what an agent still misses there). */
  hint?: (spaceId: string) => string | null;
  onPersonalChange: (all: boolean) => void;
  /** « {home} uniquement », « Toute l'organisation » or « Espaces choisis » picked. */
  onModeChange: (mode: ReachMode) => void;
  onToggle: (spaceId: string, active: boolean) => void;
  /** Marks (`true`) or unmarks a removable placement for removal at save. */
  onMarkRemoval: (spaceId: string, marked: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const kind = home && homeOwnerKind(home);
  // A personal home that is not the reader's own gets no sentence: « yours » would be false.
  const whoEdits =
    kind && (kind !== "personal" || isOwnPersonalSpace(home)) ? WHO_EDITS[kind](t, type) : null;
  // A personal space takes no other member (`personal_space_has_no_members`).
  const members = kind && kind !== "personal" && onManageMembers && (
    <Link
      to="/workspace-settings/members"
      onClick={onManageMembers}
      className="shrink-0 text-xs underline"
    >
      {t("packages.homeManageMembers", { context: type })}
    </Link>
  );
  const noteOf = (row: AudienceSpaceRow) => {
    const refusal = row.refusal ? t(ACTIVATION_REFUSAL_KEY[row.refusal], { ns: "common" }) : null;
    if (row.after === "awaitingMembers") return t("audience.space.awaitingMembers");
    if (row.write === "remove") return t("audience.space.removedOnSave", { context: type });
    return refusal ?? (runs(row.after) ? (hint?.(row.id) ?? null) : null);
  };
  // A space the reader can neither switch off nor remove keeps the package beyond its home.
  const stuck =
    !plan.chosen.all_team_spaces &&
    plan.rows.some((row) => !row.home && row.checked && !row.verb && !row.removable);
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
              owner: home?.personal
                ? {
                    space: home,
                    checked: plan.homeRuns,
                    disabled: true,
                    owner: true,
                    description: whoEdits,
                  }
                : undefined,
            }
          : undefined
      }
      team={{
        title: t("reach.team.title"),
        // A package the deployment activates everywhere takes no offer: its spaces alone.
        modes: plan.offerShown
          ? {
              value: packageMode(plan),
              onChange: onModeChange,
              own: {
                label: home
                  ? t("reach.mode.ownSpace", { space: spaceLabel(home, t) })
                  : t("reach.summary.homeOnly"),
                blocked: stuck ? t("reach.mode.ownBlocked") : undefined,
              },
              allHelp,
              allLocked: !offerEditable,
              // Each space keeps its own switch under the offer.
              rowsUnderAll: true,
            }
          : undefined,
        disabled,
        onToggle,
        testId: "audience-space",
        rows: plan.rows.map((row) => {
          const removing = row.write === "remove";
          const note = noteOf(row);
          return {
            space: row,
            checked: row.checked,
            disabled: !row.verb || removing,
            owner: row.home,
            marker: row.here && <HereBadge />,
            description: row.home ? (
              <>
                {whoEdits && <span>{whoEdits}</span>}
                {note && <span>{note}</span>}
              </>
            ) : (
              note
            ),
            // The home is never removable (its placement is `home`): its row ends on the members link.
            action: row.home
              ? members
              : row.removable && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="text-muted-foreground h-7 shrink-0 px-2 text-xs"
                    disabled={disabled}
                    aria-label={t(
                      removing ? "audience.space.undoRemoval" : "catalogue.revokeFrom",
                      {
                        space: spaceLabel(row, t),
                      },
                    )}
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
