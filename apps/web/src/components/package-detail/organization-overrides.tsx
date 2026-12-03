// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@appstrate/ui/components/collapsible";
import { ConfirmModal } from "../confirm-modal";
import { SpaceNameOf } from "../space-name";
import { useSpaces } from "../../hooks/use-spaces";
import { useRevertToOrganization, type SpaceRevert } from "../../hooks/use-org-package-settings";
import { grantedForRow } from "../../lib/space-lists";
import { spaceLabel } from "../../lib/space-label";

/**
 * Under an organization field, ONLY when some space replaces it: a folded « Remplacé dans N
 * espaces » (or the field's own `summary`), opening the list of those spaces (`OverrideItem`).
 * Absent when none does.
 */
export function OverriddenIn({
  testId,
  count,
  summary,
  children,
}: {
  testId: string;
  count: number;
  /** The folded line, when the field words it itself (« Bloquées dans N espaces »). */
  summary?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("settings");
  if (count === 0) return null;
  return (
    <Collapsible className="group/overrides text-xs" data-testid={testId}>
      <CollapsibleTrigger className="text-muted-foreground hover:text-foreground focus-visible:ring-ring desktop-pointer:h-8 inline-flex h-11 items-center gap-1 rounded-sm bg-transparent p-0 text-xs outline-none focus-visible:ring-2">
        {summary ?? t("packageOrg.overridden", { count })}
        <ChevronDown
          className="size-3 transition-transform group-data-open/overrides:rotate-180"
          aria-hidden
        />
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted>
        <ul className="mt-1.5 flex flex-col gap-1">{children}</ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * One space that replaces the field: its name, its own `value` when the field has one to show,
 * then « Rétablir », which clears what the space sets once confirmed (its members are affected at
 * once), offered only where the caller may configure the package in that space.
 */
export function OverrideItem({
  packageId,
  spaceId,
  value,
  revert,
}: {
  packageId: string;
  spaceId: string;
  value?: string;
  revert: SpaceRevert;
}) {
  const { t } = useTranslation("settings");
  const { data: spaces } = useSpaces();
  const reverting = useRevertToOrganization(packageId);
  const [confirming, setConfirming] = useState(false);
  const space = spaces?.find((s) => s.id === spaceId);
  const permission = revert.kind === "block" ? "integrations:configure" : "agents:configure";
  const name = space ? spaceLabel(space, t) : "";
  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-1"
      data-testid={`org-override-${spaceId}`}
    >
      <SpaceNameOf spaceId={spaceId} />
      {value !== undefined && (
        <span className="text-muted-foreground min-w-0 truncate">{value}</span>
      )}
      {space && grantedForRow(spaces, spaceId, permission) && (
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="desktop-pointer:h-8 h-11 px-2 text-xs"
            disabled={reverting.isPending}
            aria-label={t("packageOrg.revertIn", { space: name })}
            onClick={() => setConfirming(true)}
          >
            {t("packageOrg.revert")}
          </Button>
          <ConfirmModal
            open={confirming}
            onClose={() => setConfirming(false)}
            title={t("packageOrg.revertIn", { space: name })}
            description={
              value !== undefined
                ? t("packageOrg.revertConfirm", { space: name, value })
                : t("packageOrg.revertConfirmNoValue", { space: name })
            }
            confirmLabel={t("packageOrg.revert")}
            isPending={reverting.isPending}
            onConfirm={() =>
              reverting.mutate({ spaceId, revert }, { onSuccess: () => setConfirming(false) })
            }
          />
        </>
      )}
    </li>
  );
}
