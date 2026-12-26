// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { PackageType } from "@appstrate/core/validation";
import type { BreadcrumbEntry } from "../stores/breadcrumb-store";
import { packageListRest } from "../lib/addresses";
import { useCanReach } from "./use-can-reach";
import { libraryRow, useCatalogueLibrary } from "./use-library";
import { useStudioPath } from "./use-scope";

/** The first crumb of the assistant's agent page and package page: My assistant, which lists it. */
export function useAssistantCrumb(): BreadcrumbEntry {
  const { t } = useTranslation("common");
  const page = useStudioPath()("assistant");
  const canReach = useCanReach();
  return { label: t("nav.assistant"), href: canReach(page) ? page : undefined };
}

/** The first crumb of a package's page: its family's list, My assistant for the reader's own. */
export function usePackageListCrumb(type: PackageType, packageId?: string): BreadcrumbEntry {
  const { t } = useTranslation(["agents", "settings"]);
  const studio = useStudioPath();
  const assistantCrumb = useAssistantCrumb();
  const { data: library } = useCatalogueLibrary({ enabled: type === "agent" && !!packageId });
  if (packageId && libraryRow(library, packageId)?.is_assistant) return assistantCrumb;
  return {
    label:
      type === "agent" ? t("detail.breadcrumb") : t(`packages.type.${type}s`, { ns: "settings" }),
    href: studio(packageListRest(type)),
  };
}
