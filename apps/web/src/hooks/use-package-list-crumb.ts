// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import type { BreadcrumbEntry } from "../stores/breadcrumb-store";
import { packageListRest } from "../lib/addresses";
import { useStudioPath } from "./use-scope";

/** The first crumb of a package's page: its family's list. */
export function usePackageListCrumb(type: PackageType): BreadcrumbEntry {
  const { t } = useTranslation(["agents", "settings"]);
  const studio = useStudioPath();
  return {
    label:
      type === "agent" ? t("detail.breadcrumb") : t(`packages.type.${type}s`, { ns: "settings" }),
    href: studio(packageListRest(type)),
  };
}
