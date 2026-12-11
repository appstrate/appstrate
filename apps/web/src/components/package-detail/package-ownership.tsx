// SPDX-License-Identifier: Apache-2.0

import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { GitFork } from "lucide-react";
import { Alert, AlertDescription } from "@appstrate/ui/components/alert";
import { Skeleton } from "@appstrate/ui/components/skeleton";
import type { PackageType } from "@appstrate/core/validation";
import { usePackagePagePath } from "../../hooks/use-sheet-opens";

/** Whose package this is: system (read-only), a fork's origin, or someone else's draft. An agent never says read-only; its header marks system agents. */
export function PackageOwnershipNotice({
  type,
  isOwned,
  forkedFrom,
  draftReadOnly,
  pending = false,
}: {
  type: PackageType;
  isOwned: boolean;
  forkedFrom: string | null;
  /** Nothing is published and the working copy is not this reader's. */
  draftReadOnly: boolean;
  /** The package detail (source, origin, draft) is still on its way: the notice's place is held, not left to pop in. */
  pending?: boolean;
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

  if (pending) return <Skeleton className="mb-4 h-12 w-full rounded-lg" />;

  return (
    <>
      {draftReadOnly && (
        <Alert className="mb-4">
          <AlertDescription>{t("detail.draftReadOnly")}</AlertDescription>
        </Alert>
      )}
      {!isOwned && type !== "agent" && (
        <Alert variant="info" className="mb-4">
          <AlertDescription className="flex flex-wrap items-center gap-x-3">
            <span>{t("ownership.readOnly")}</span>
            {origin}
          </AlertDescription>
        </Alert>
      )}
      {isOwned && origin && (
        <Alert role="note" icon={GitFork} className="mb-4">
          <AlertDescription>{origin}</AlertDescription>
        </Alert>
      )}
    </>
  );
}
