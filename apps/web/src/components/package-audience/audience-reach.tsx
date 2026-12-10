// SPDX-License-Identifier: Apache-2.0

// « Accès » on the shared reach editor: the team spaces in three modes (its home alone, the whole
// organization, the chosen ones). Under the chosen ones a team space's checkbox is its access,
// with the note that says what the tick cannot (switched off there, waiting for members, removed on
// save, locked, what an agent misses), the home first: who edits the package, and the link to the
// home's members. The whole organization lists none: its tiles show the spaces that switched it off.

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { PackageType } from "@appstrate/core/validation";
import { HereBadge } from "../here-badge";
import { SpaceTileStack } from "../space-name";
import { ReachEditor } from "../reach-editor";
import type { SpaceListed } from "../space-name";
import { spaceLabel } from "../../lib/space-label";
import { homeOnlyText } from "../../lib/reach-summary";
import { homeOwnerKind } from "../../lib/package-owner";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { isListedSpace } from "../../lib/team-space";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import {
  homeOnlyBlocked,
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
  onManageActivation,
  onModeChange,
  onToggle,
}: {
  plan: Pick<AudiencePlan, "rows" | "chosen" | "switchedOff" | "offerShown" | "ownShown">;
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
  /** Opens « Activation » over the dialog; absent when the reader may flip no space's switch: the
   * note then only says each space chooses. */
  onManageActivation?: () => void;
  /** « {home} uniquement », « Toute l'organisation » or « Espaces choisis » picked. */
  onModeChange: (mode: ReachMode) => void;
  onToggle: (spaceId: string, active: boolean) => void;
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
    if (row.checked && row.after === "off")
      return t("audience.space.switchedOff", { context: type });
    return refusal ?? (runs(row.after) ? (hint?.(row.id) ?? null) : null);
  };
  // A space the reader may not untick keeps the package beyond its home.
  const stuck = !plan.chosen.all_team_spaces && homeOnlyBlocked(plan.rows);
  const switchedOff = plan.switchedOff;
  const allDetail = switchedOff.length > 0 && (
    <span
      className="text-muted-foreground flex items-center gap-2 text-xs"
      data-testid="audience-switched-off"
    >
      <SpaceTileStack spaces={switchedOff.filter(isListedSpace)} max={4} />
      {t("audience.teams.switchedOffIn", {
        spaces: switchedOff.map((row) => spaceLabel(row, t)).join(", "),
        context: type,
      })}
    </span>
  );
  // Access is decided here; whether each space runs it, in « Activation » when the reader may act.
  const activationNote = (
    <p className="text-muted-foreground text-xs" data-testid="audience-activation-note">
      {t("activation.accessNote", { context: type })}
      {onManageActivation && (
        <>
          {" "}
          <button
            type="button"
            className="text-foreground text-xs underline"
            onClick={onManageActivation}
            data-testid="audience-manage-activation"
          >
            {t("activation.manage")}
          </button>
        </>
      )}
    </p>
  );
  return (
    <ReachEditor
      team={{
        note: activationNote,
        // A package the deployment activates everywhere takes no offer: its spaces alone.
        modes: plan.offerShown
          ? {
              value: packageMode(plan),
              onChange: onModeChange,
              own: plan.ownShown
                ? {
                    label: homeOnlyText(t, home ?? null),
                    space: home,
                    blocked: stuck ? t("reach.mode.ownBlocked") : undefined,
                  }
                : undefined,
              allHelp: t("audience.teams.allSummary", { context: type }),
              allDetail,
              allLocked: !offerEditable,
            }
          : undefined,
        disabled,
        onToggle,
        testId: "audience-space",
        rows: [
          // A personal home is no team space: its row leads the list, read-only.
          ...(home?.personal
            ? [
                {
                  space: home,
                  checked: true,
                  disabled: true,
                  owner: true,
                  description: whoEdits,
                },
              ]
            : []),
          ...plan.rows.map((row) => {
            const note = noteOf(row);
            return {
              space: row,
              checked: row.checked,
              disabled: !row.verb,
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
              // The home's row ends on the link to its members.
              action: row.home ? members : undefined,
            };
          }),
        ],
      }}
    />
  );
}
