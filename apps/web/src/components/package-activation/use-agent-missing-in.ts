// SPDX-License-Identifier: Apache-2.0

import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { libraryRow, useCatalogueLibrary } from "../../hooks/use-library";
import { packageDetailQueryOptions } from "../../hooks/use-packages";
import { useHereSpaceId } from "../../hooks/use-spans-spaces";
import { useCurrentOrgId } from "../../hooks/use-scope";
import { missingIntegrations } from "../../lib/activation-closure";
import { cataloguePlacement, detailSpace } from "../../lib/catalogue-placement";

/**
 * Under each space an agent runs in, the integrations it declares that are still off there
 * (« Il lui manque … »); `undefined` for any other package, or an agent declaring none. The
 * manifest is read where the reader stands, else from a space that holds the agent.
 */
export function useAgentMissingIn(
  packageId: string,
): ((spaceId: string) => string | null) | undefined {
  const { t } = useTranslation("settings");
  const orgId = useCurrentOrgId();
  const hereSpaceId = useHereSpaceId();
  const library = useCatalogueLibrary();
  const loaded = libraryRow(library.data, packageId);
  const from = loaded
    ? detailSpace(cataloguePlacement(loaded, hereSpaceId), library.data?.spaces ?? [], hereSpaceId)
    : undefined;
  const { data: agent } = useQuery({
    ...packageDetailQueryOptions("agent", { orgId, spaceId: from ?? null }, packageId),
    enabled: !!orgId && !!from && loaded?.type === "agent",
    retry: false,
  });
  const declared = agent?.dependencies.integrations ?? [];
  if (declared.length === 0) return undefined;
  return (spaceId) => {
    const names = missingIntegrations(
      declared,
      library.data?.packages.integration ?? [],
      spaceId,
      () => true,
    ).map((entry) => entry.name);
    return names.length > 0 ? t("catalogue.sheet.missing", { names: names.join(", ") }) : null;
  };
}
