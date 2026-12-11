// SPDX-License-Identifier: Apache-2.0

// « Accès » on the shared reach editor: the team spaces in three modes (its owner alone, the whole
// organization, the chosen ones), each space with two controls: its checkbox is its access, its
// switch whether the package runs there. A note under the name says what the controls cannot
// (waiting for members, removed on save, locked, what an agent misses), the owner first: who edits
// the package, and the link to the owner's members. The reader's personal space, which takes no
// access, leads with its switch alone when the package is there.

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { PackageType } from "@appstrate/core/validation";
import { Switch } from "@appstrate/ui/components/switch";
import { HereBadge } from "../here-badge";
import { ReachEditor } from "../reach-editor";
import type { SpaceListed } from "../space-name";
import { spaceLabel } from "../../lib/space-label";
import { homeOwnerKind } from "../../lib/package-owner";
import { isOwnPersonalSpace } from "../../lib/own-personal-space";
import { ACTIVATION_REFUSAL_KEY, type ActivationRefusal } from "../../lib/catalogue-gates";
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
  personalSpace,
  onManageMembers,
  disabled,
  offerEditable,
  hint,
  onModeChange,
  onToggle,
  onSwitch,
}: {
  plan: Pick<AudiencePlan, "rows" | "chosen" | "offerShown" | "ownShown" | "byAccess" | "personal">;
  /** The package's type: its notes agree in gender with it. */
  type: PackageType;
  /** Absent when the listing lacks the home: its row, if any, then says nothing of who edits. */
  home?: HomeListed;
  /** The reader's own personal space as the listing draws it, for its row. */
  personalSpace?: SpaceListed;
  /** Stands in the home space; absent when the reader cannot enter it. */
  onManageMembers?: () => void;
  disabled?: boolean;
  /** The reader may change the offer. */
  offerEditable: boolean;
  /** A line under a space the package will run in (what an agent still misses there). */
  hint?: (spaceId: string) => string | null;
  /** « Propriétaire uniquement », « Toute l'organisation » or « Espaces choisis » picked. */
  onModeChange: (mode: ReachMode) => void;
  /** A checkbox moved: the access where the dialog chooses one, the switch elsewhere. */
  onToggle: (spaceId: string, checked: boolean) => void;
  /** A switch moved. */
  onSwitch: (spaceId: string, active: boolean) => void;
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
      className="w-fit text-xs underline"
    >
      {t("packages.homeManageMembers", { context: type })}
    </Link>
  );
  const refusalText = (refusal: ActivationRefusal | null) =>
    refusal ? t(ACTIVATION_REFUSAL_KEY[refusal], { ns: "common" }) : null;
  const noteOf = (row: AudienceSpaceRow) => {
    if (row.after === "awaitingMembers") return t("audience.space.awaitingMembers");
    if (row.write === "remove") return t("audience.space.removedOnSave", { context: type });
    if (row.previous)
      return row.checked
        ? t("audience.space.previousOwner")
        : t("audience.space.removedOnSave", { context: type });
    return (
      refusalText(row.refusal) ??
      (row.checked ? refusalText(row.switchRefusal) : null) ??
      (runs(row.after) ? (hint?.(row.id) ?? null) : null)
    );
  };
  const switchOf = (space: { id: string }, name: string, active: boolean, verb: string | null) => (
    <Switch
      checked={active}
      disabled={disabled || !verb}
      onCheckedChange={(on) => onSwitch(space.id, on)}
      aria-label={t("activation.switch", { space: name })}
      data-testid={`audience-switch-${space.id}`}
    />
  );
  // A space the reader may not untick keeps the package beyond its owner.
  const stuck = !plan.chosen.all_team_spaces && homeOnlyBlocked(plan.rows);
  const own = plan.personal;
  const ownRefusal = own && refusalText(own.switchRefusal);
  const ownRow = own &&
    personalSpace && {
      space: personalSpace,
      checked: true,
      disabled: true,
      pinned: true,
      owner: own.home,
      description: (
        <>
          {own.home && whoEdits && <span>{whoEdits}</span>}
          {ownRefusal && <span>{ownRefusal}</span>}
        </>
      ),
      action: switchOf(own, spaceLabel(personalSpace, t), own.active, own.switchVerb),
    };
  return (
    <ReachEditor
      team={{
        // A package the deployment activates everywhere takes no offer: its spaces alone.
        modes: plan.offerShown
          ? {
              value: packageMode(plan),
              onChange: onModeChange,
              own: plan.ownShown
                ? {
                    label: t("audience.ownerOnly"),
                    help: t("audience.ownerOnlyHelp"),
                    blocked: stuck ? t("reach.mode.ownBlocked") : undefined,
                  }
                : undefined,
              allHelp: t("audience.teams.allSummary", { context: type }),
              allLocked: !offerEditable,
            }
          : undefined,
        columns: plan.byAccess
          ? {
              tick: t("audience.columns.access"),
              action: t("audience.columns.active", { context: type }),
            }
          : undefined,
        disabled,
        onToggle,
        testId: "audience-space",
        rows: [
          ...(ownRow
            ? [ownRow]
            : // Another member's personal home is no team space: its row leads the list, read-only.
              home?.personal
              ? [{ space: home, checked: true, disabled: true, owner: true, description: whoEdits }]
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
                  {members}
                  {note && <span>{note}</span>}
                </>
              ) : (
                note
              ),
              action: plan.byAccess
                ? switchOf(row, spaceLabel(row, t), row.active, row.switchVerb)
                : undefined,
            };
          }),
        ],
      }}
    />
  );
}
