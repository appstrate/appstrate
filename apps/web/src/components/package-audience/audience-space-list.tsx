// SPDX-License-Identifier: Apache-2.0

/**
 * The spaces of « Qui peut utiliser »: one checkbox per space, ticked where the package will run
 * (or, for a space the reader may only place it in, be placed) once the dialog is saved, with the
 * state that tick leaves and, where the reader may not change it, why. A placement left off that
 * the reader may take away offers « Retirer », undone by « Annuler » until the save. Scrolls
 * within the dialog so the dialog fits a small window.
 */

import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@appstrate/ui/components/button";
import { CheckboxField } from "../app-ui/checkbox-field";
import { ACTIVATION_REFUSAL_KEY } from "../../lib/catalogue-gates";
import type { AudienceSpaceRow } from "../../lib/audience-spaces";

export function AudienceSpaceList({
  packageName,
  rows,
  hereSpaceId,
  disabled,
  hint,
  onToggle,
  onMarkRemoval,
}: {
  packageName: string;
  rows: readonly AudienceSpaceRow[];
  /** The working space, marked « ici ». */
  hereSpaceId: string | null;
  disabled?: boolean;
  /** A line under a space the package will run in (what an agent still misses there). */
  hint?: (spaceId: string) => string | null;
  onToggle: (spaceId: string, active: boolean) => void;
  /** Marks (`true`) or unmarks a removable placement for removal at save. */
  onMarkRemoval: (spaceId: string, marked: boolean) => void;
}) {
  const { t } = useTranslation(["settings", "common"]);
  const idPrefix = useId();
  if (rows.length === 0) {
    return <p className="text-muted-foreground text-sm">{t("catalogue.activeNowhere")}</p>;
  }
  const stateOf = (row: AudienceSpaceRow) => {
    // Ticked where the reader may only place it: its members switch it on.
    if (row.active && !row.projected && row.verb === "share") {
      return t("audience.space.awaitingMembers");
    }
    if (row.removing) return t("catalogue.sheet.absent");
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
      : row.active
        ? (hint?.(row.id) ?? null)
        : null;
  return (
    <ul className="divide-border max-h-[min(15rem,30svh)] divide-y overflow-y-auto rounded-lg border">
      {rows.map((row) => {
        const note = noteOf(row);
        return (
          <li key={row.id} className="flex items-start justify-between gap-2 px-3 py-2.5">
            <CheckboxField
              id={`${idPrefix}-${row.id}`}
              checked={row.active}
              disabled={disabled || row.verb === "none"}
              onCheckedChange={(checked) => onToggle(row.id, checked === true)}
              aria-label={t("catalogue.spaceSwitch", { package: packageName, space: row.name })}
              data-testid={`audience-space-${row.id}`}
              label={
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate">{row.name}</span>
                  {row.id === hereSpaceId && (
                    <span className="bg-primary/15 text-primary rounded px-1 text-[10px] leading-4 font-medium">
                      {t("catalogue.here")}
                    </span>
                  )}
                </span>
              }
              description={
                <>
                  <span className="block">{stateOf(row)}</span>
                  {note && <span className="mt-1 block">{note}</span>}
                </>
              }
            />
            {row.removable && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="text-muted-foreground h-7 shrink-0 px-2 text-xs"
                disabled={disabled}
                aria-label={
                  row.removing ? undefined : t("catalogue.revokeFrom", { space: row.name })
                }
                data-testid={`audience-remove-${row.id}`}
                onClick={() => onMarkRemoval(row.id, !row.removing)}
              >
                {t(row.removing ? "btn.cancel" : "btn.remove", { ns: "common" })}
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
