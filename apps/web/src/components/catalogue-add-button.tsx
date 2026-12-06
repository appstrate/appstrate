// SPDX-License-Identifier: Apache-2.0

/**
 * The deed and the state of a Découvrir card, in one slot: add the package, or say it is added.
 *
 * With a working space, the working space is the context: « Ajouter » adds it there in one
 * click, and « Ajouté » says it runs there, a state, not a control (removal there lives in the
 * package's menu). In « Tous les espaces » no space is the context: « Gérer l'accès… » opens
 * « Accès » (`onOpenAudience`), which decides every space at once, beside the team spaces it runs
 * in, the ones the dialog ticks: their count, or « Toutes » when it runs in every one, those
 * created later included. Without `onOpenAudience` (the dialog is not the reader's) that state
 * stands alone.
 *
 * `spaces` holds only the spaces where it runs or where the reader may add it (`mayActivateIn`),
 * so no deed leads to a refusal.
 */
import { useTranslation } from "react-i18next";
import { Check, Plus } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";

export interface AddableSpace {
  id: string;
  /** Already running there. */
  active: boolean;
  personal: boolean;
}

/** The button's height and type: the state takes the same, so a card does not jump on a click. */
const SLOT = "h-7 gap-1 px-2 text-xs";

function Added({ label }: { label: string }) {
  return (
    <Badge variant="success" className={`${SLOT} rounded-md font-medium`}>
      <Check className="size-3.5" aria-hidden />
      {label}
    </Badge>
  );
}

export function CatalogueAddButton({
  spaces,
  workingSpaceId,
  busy,
  onAdd,
  onOpenAudience,
  everyTeamSpace,
}: {
  spaces: AddableSpace[];
  /** Runs in every team space, those created later included (the offer, or the deployment). */
  everyTeamSpace: boolean;
  /** The space the app works in; null in « Tous les espaces ». */
  workingSpaceId: string | null;
  busy: boolean;
  /** Adds it to the working space. */
  onAdd: (spaceId: string) => void;
  /** Opens « Accès » on the package, in « Tous les espaces »; absent when not the reader's. */
  onOpenAudience?: () => void;
}) {
  const { t } = useTranslation("settings");

  if (workingSpaceId) {
    const working = spaces.find((space) => space.id === workingSpaceId);
    if (!working) return null;
    if (working.active) return <Added label={t("catalogue.added")} />;
    return (
      <Button
        size="sm"
        variant="outline"
        className={SLOT}
        disabled={busy}
        onClick={() => onAdd(working.id)}
      >
        <Plus aria-hidden />
        {t("common:btn.add")}
      </Button>
    );
  }

  // « Tous les espaces »: what the dialog ticks, its team spaces. A personal space is the reader's
  // own and the dialog sets those apart, so it is not counted here.
  const teamActive = spaces.filter((space) => space.active && !space.personal).length;
  const state = everyTeamSpace
    ? t("catalogue.addedAllTeams")
    : teamActive > 0
      ? t("catalogue.addedCount", { count: teamActive })
      : undefined;
  if (!onOpenAudience) return state ? <Added label={state} /> : null;
  return (
    <Button size="sm" variant="outline" className={SLOT} onClick={onOpenAudience}>
      {t("packages.share")}
      {state && (
        <>
          <span aria-hidden className="text-success flex items-center gap-0.5 tabular-nums">
            <Check />
            {everyTeamSpace ? t("catalogue.allTeamsShort") : teamActive}
          </span>
          <span className="sr-only">{state}</span>
        </>
      )}
    </Button>
  );
}
