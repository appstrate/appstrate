// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { GitFork } from "lucide-react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import type { PackageType } from "@appstrate/core/validation";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";

/** Whose package this is: a fork's origin, or someone else's draft. That a system package is read-only is its sheet's to say, where it is duplicated. */
export function PackageOwnershipNotice({
  type,
  forkedFrom,
  draftReadOnly,
}: {
  type: PackageType;
  forkedFrom: string | null;
  /** Nothing is published and the working copy is not this reader's. */
  draftReadOnly: boolean;
}) {
  const { t } = useTranslation("agents");
  const packagePage = usePackagePagePath();
  const originPage = forkedFrom && packagePage(type, forkedFrom);
  const origin = forkedFrom && (
    <span className="text-muted-foreground">
      {t("ownership.forkedFrom")}
      {originPage ? (
        <Link to={originPage} className="text-primary hover:underline">
          {forkedFrom}
        </Link>
      ) : (
        forkedFrom
      )}
    </span>
  );

  return (
    <>
      {draftReadOnly && (
        <Alert className="mb-4">
          <AlertDescription>{t("detail.draftReadOnly")}</AlertDescription>
        </Alert>
      )}
      {origin && (
        <Alert role="note" icon={GitFork} className="mb-4">
          <AlertDescription>{origin}</AlertDescription>
        </Alert>
      )}
    </>
  );
}
