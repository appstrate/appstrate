// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { Trans, useTranslation } from "react-i18next";
import { ArrowRightLeft } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";

/** The integration recommended in place of the one on screen, which keeps working: said, never imposed. */
export function ReplacementNotice({ replacedBy }: { replacedBy: string | null }) {
  const { t } = useTranslation("agents");
  const packagePage = usePackagePagePath();
  const row = libraryRow(useCatalogueLibrary({ enabled: !!replacedBy }).data, replacedBy ?? "");
  if (!replacedBy) return null;
  const name = row?.name || replacedBy;
  // Not in the library: this reader may open it nowhere.
  const page = row && packagePage("integration", replacedBy);
  return (
    <Alert
      variant="info"
      role="note"
      icon={ArrowRightLeft}
      className="mb-4"
      data-testid="integration-replacement"
    >
      <AlertTitle>
        <Trans
          t={t}
          i18nKey="replacement.title"
          components={{
            integration: page ? (
              <Link to={page} className="text-primary hover:underline">
                {name}
              </Link>
            ) : (
              <span>{name}</span>
            ),
          }}
        />
      </AlertTitle>
      <AlertDescription>{t("replacement.description")}</AlertDescription>
    </Alert>
  );
}
