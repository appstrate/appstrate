// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { FileText } from "lucide-react";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import { DetailSectionCard } from "../detail-section-card";
import { OperationalStat } from "../operational-stat";
import { RoleLimitNotice } from "../role-limit-notice";

/** What the sheet asks of the role: the catalogue's floor. */
const SHEET_READ = ["spaces:read"];

/**
 * A Studio page's « Définition » card, and its skeleton: what the package is, read-only — its
 * description, then `children` rows. It is edited on its sheet (spec §6.1), which the « Package »
 * card beside it opens (`PackageCard`); for a reader the sheet does not open for, once that is
 * known, the role's refusal stands under it.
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
  const { opens, settled } = useSheetOpens();
  const open = !!packageId && opens(packageId);
  return (
    <DetailSectionCard title={t("detail.overview.definition")} icon={FileText} bodyClassName="p-0">
      <dl className="divide-y">
        <OperationalStat
          size="text"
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
