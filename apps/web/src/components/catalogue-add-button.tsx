// SPDX-License-Identifier: Apache-2.0

/**
 * The deed and the state of a Découvrir card, in one slot: add the package, or say it is added.
 *
 * With a working space, the working space is the context: « Ajouter » adds it there in one
 * click, and « Ajouté » says it runs there, a state, not a control (removal there lives in the
 * package's menu). In « Tous les espaces » no space is the context: the slot opens « Qui peut
 * utiliser » (`onOpenAudience`), which decides every space at once, under « Ajouter à… » while a
 * space is left to add it to, else the count of the spaces it runs in. Without `onOpenAudience`
 * (the dialog is not the reader's) the count stands alone.
 *
 * `spaces` holds only the spaces where it runs or where the reader may add it (`mayActivateIn`),
 * so no deed leads to a refusal; nothing is drawn where there is neither.
 */
import { useTranslation } from "react-i18next";
import { Check, Plus } from "lucide-react";
import { Badge } from "@appstrate/ui/components/badge";
import { Button } from "@appstrate/ui/components/button";

export interface AddableSpace {
  id: string;
  /** Already running there. */
  active: boolean;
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
}: {
  spaces: AddableSpace[];
  /** The space the app works in; null in « Tous les espaces ». */
  workingSpaceId: string | null;
  busy: boolean;
  /** Adds it to the working space. */
  onAdd: (spaceId: string) => void;
  /** Opens « Qui peut utiliser » on the package, in « Tous les espaces »; absent when not the reader's. */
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

  const activeCount = spaces.filter((space) => space.active).length;
  const alreadyIn = activeCount > 0 ? t("catalogue.addedCount", { count: activeCount }) : undefined;
  if (!onOpenAudience) return alreadyIn ? <Added label={alreadyIn} /> : null;
  if (activeCount < spaces.length) {
    return (
      <Button size="sm" variant="outline" className={SLOT} onClick={onOpenAudience}>
        <Plus aria-hidden />
        {t("catalogue.addToMenu")}
        {alreadyIn && (
          <>
            <span aria-hidden className="text-success flex items-center gap-0.5 tabular-nums">
              <Check />
              {activeCount}
            </span>
            <span className="sr-only">{alreadyIn}</span>
          </>
        )}
      </Button>
    );
  }
  return alreadyIn ? (
    <Button
      size="sm"
      variant="outline"
      className={`${SLOT} text-success hover:text-success`}
      onClick={onOpenAudience}
    >
      <Check aria-hidden />
      {alreadyIn}
    </Button>
  ) : null;
}
