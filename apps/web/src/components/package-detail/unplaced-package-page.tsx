// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LayoutGrid } from "lucide-react";
import { DetailTabs, DetailTabPanel, type DetailTab } from "../detail-tabs";
import { PackageDetailBar, type PackageDetailBarDetail } from "./package-detail-bar";
import { PackageOffHereAlert } from "./package-off-here-alert";

const OVERVIEW = "overview";

/**
 * A Studio page whose package is not placed in the working space: its content answers from
 * another of the reader's spaces (RBAC spec §6.8), but nothing of this space's (runs, memory,
 * configuration, connections) exists. The page says so, offers the activation, and shows what the
 * package is; its sheet holds the rest.
 */
export function UnplacedPackagePage({
  bar,
  definition,
}: {
  bar: PackageDetailBarDetail;
  /** Its « Définition » card (`DefinitionCard`). */
  definition: ReactNode;
}) {
  const { t } = useTranslation("agents");
  const tabs: DetailTab<typeof OVERVIEW>[] = [
    { value: OVERVIEW, label: t("detail.tabOverview"), icon: LayoutGrid },
  ];
  return (
    <DetailTabs value={OVERVIEW} onChange={() => {}}>
      <PackageDetailBar detail={bar} tabs={tabs} />
      <PackageOffHereAlert packageId={bar.id} off="unplaced" />
      <DetailTabPanel value={OVERVIEW}>
        <div className="grid items-start gap-6 lg:grid-cols-2">{definition}</div>
      </DetailTabPanel>
    </DetailTabs>
  );
}
