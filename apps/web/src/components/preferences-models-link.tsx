// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { useOrgPath } from "../hooks/use-scope";

/** A link to the caller's own keys in this organization (Moi ici › Mes clés). */
export function PreferencesModelsLink({ children }: { children: ReactNode }) {
  const orgPath = useOrgPath();
  return (
    <Link to={orgPath("me/models")} className="underline underline-offset-2">
      {children}
    </Link>
  );
}
