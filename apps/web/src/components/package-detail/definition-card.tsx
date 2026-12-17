// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FileText } from "lucide-react";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import { DetailSectionCard } from "../detail-section-card";
import { OperationalStat } from "../operational-stat";
import { RoleLimitNotice } from "../role-limit-notice";

/** What the sheet asks of the role: the catalogue's floor. */
const SHEET_READ = ["spaces:read"];

/**
 * A Studio page's « Définition » card, and its skeleton: what the package is, read-only — its
 * description, then `children` rows. It is edited on its sheet (spec §6.1), which « Voir le
 * package » opens for a reader the sheet opens for; else, once that is known, the role's refusal
 * stands where the link would be.
 */
export function DefinitionCard({
  packageId,
  description,
  children,
}: {
  packageId: string | undefined;
  description: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const { opens, settled } = useSheetOpens();
  const open = !!packageId && opens(packageId);
  return (
    <DetailSectionCard
      title={t("detail.overview.definition")}
      icon={FileText}
      bodyClassName="p-0"
      headerAction={
        open && packageId
          ? { label: t("detail.overview.viewPackage"), to: sheet(packageId) }
          : undefined
      }
    >
      <dl className="divide-y">
        <OperationalStat
          size="sm"
          label={t("detail.overview.description")}
          value={
            description || (
              <span className="text-muted-foreground">{t("detail.overview.noDescription")}</span>
            )
          }
        />
        {children}
      </dl>
      {settled && !open && (
        <div className="border-t p-4">
          <RoleLimitNotice
            refusal={{ refusal: "agents:detail.roleLimit.section", needs: SHEET_READ }}
          />
        </div>
      )}
    </DetailSectionCard>
  );
}
