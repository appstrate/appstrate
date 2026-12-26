// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Alert, AlertDescription, AlertTitle } from "@appstrate/ui/components/alert";
import { Button } from "@appstrate/ui/components/button";
import { usePackageActivation } from "../../hooks/use-library";
import { useSpansSpaces } from "../../hooks/use-spans-spaces";
import type { OffHere } from "../../lib/package-availability";

/**
 * The package does not run in the working space: switched OFF there, or not placed there at all
 * (its content is read from another of the reader's spaces). Only the execution doors refuse it.
 * The button shows only with the `activation` grant from the library row (RBAC spec §3.6);
 * otherwise the banner states the blockage alone. Silent in « Tous les espaces »: the header names
 * the spaces the package runs in, and « Gérer l'accès… » places it. Stays mounted once the package
 * runs: « Accès », which « Activer » may open, outlives the line that opened it.
 */
export function PackageOffHereAlert({
  packageId,
  off,
  children,
}: {
  packageId: string;
  off: OffHere;
  /** What still runs, when something does. */
  children?: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const spanning = useSpansSpaces();
  const { mayActivate, activate, pending } = usePackageActivation(packageId, {
    enabled: off !== null,
  });

  if (spanning || off === null) return null;

  return (
    <Alert
      variant="destructive"
      className="mb-4"
      action={
        mayActivate && (
          <Button size="sm" disabled={pending} onClick={() => activate()}>
            {t("detail.activate")}
          </Button>
        )
      }
    >
      <AlertTitle>
        {t(off === "unplaced" ? "detail.unplacedHere" : "detail.deactivatedHere")}
      </AlertTitle>
      {children && <AlertDescription>{children}</AlertDescription>}
    </Alert>
  );
}
