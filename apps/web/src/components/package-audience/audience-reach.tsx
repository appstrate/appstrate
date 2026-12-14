// SPDX-License-Identifier: Apache-2.0

// « Accès » on the shared reach editor: the team spaces in three modes (its owner alone, the whole
// organization, the chosen ones), each space with two controls: its checkbox is its access, its
// switch whether the package runs there. Tags after the name, on its line, say what the space is
// to it (owner, former owner, here), then what the controls cannot (waiting for members, removed on
// save, locked, what an agent misses). The reader's personal space, which takes no access, leads
// with its switch alone when the package is there.

import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import { Switch } from "@appstrate/ui/components/switch";
import { HereBadge, SpaceTag } from "../here-badge";
import { ReachEditor } from "../reach-editor";
import type { SpaceListed } from "../space-name";
import { spaceLabel } from "../../lib/space-label";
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

export function AudienceReach({
  plan,
  type,
  home,
  personalSpace,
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
  /** The owner as the listing draws it: a personal one not the reader's leads the list. */
  home?: HomeListed;
  /** The reader's own personal space as the listing draws it, for its row. */
  personalSpace?: SpaceListed;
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
  // A note is a tag on the row's line: a refusal shows « Non modifiable », its sentence on hover.
  const note = (text: string, title?: string) => <SpaceTag title={title}>{text}</SpaceTag>;
  const refusalNote = (refusal: ActivationRefusal | null) =>
    refusal ? note(t("reach.locked"), t(ACTIVATION_REFUSAL_KEY[refusal], { ns: "common" })) : null;
  const noteOf = (row: AudienceSpaceRow) => {
    if (row.after === "awaitingMembers") return note(t("audience.space.awaitingMembers"));
    if (row.write === "remove" || (row.previous && !row.checked))
      return note(t("audience.space.removedOnSave", { context: type }));
    const missing = runs(row.after) ? hint?.(row.id) : null;
    return (
      refusalNote(row.refusal) ??
      (row.checked ? refusalNote(row.switchRefusal) : null) ??
      (missing ? note(missing) : null)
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
  const ownRow = own &&
    personalSpace && {
      space: personalSpace,
      checked: true,
      disabled: true,
      pinned: true,
      owner: own.home,
      marker: refusalNote(own.switchRefusal),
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
              ? [{ space: home, checked: true, disabled: true, owner: true }]
              : []),
          ...plan.rows.map((row) => {
            const after = noteOf(row);
            return {
              space: row,
              checked: row.checked,
              disabled: !row.verb,
              owner: row.home,
              marker: (row.previous || row.here || after) && (
                <>
                  {row.previous && <SpaceTag>{t("audience.space.previousOwner")}</SpaceTag>}
                  {row.here && <HereBadge />}
                  {after}
                </>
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
