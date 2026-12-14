// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LibraryBig, Plus, Upload } from "lucide-react";
import type { PackageType } from "@appstrate/core/validation";
import { packagePermission, spacePackagePermission } from "@appstrate/core/permissions";
import { PageActionsMenu } from "../components/page-actions-menu";
import { catalogueHref } from "../lib/catalogue-link";
import type { MenuAction } from "../lib/menu-action";
import { useCreationHandoff } from "./use-creation-handoff";
import { useOrgSlug } from "./use-scope";
import { useSpaceAction, useSpacesFor } from "./use-space-action";

/**
 * A package index's deeds (browse, import, create), each opened in the space the action acts in
 * (`space`). Derived, never remembered: no opening inherits an earlier one's.
 */
export function usePackageIndexActions(type: PackageType, createLabel: string) {
  const { t } = useTranslation(["settings", "common"]);
  const org = useOrgSlug();
  const write = packagePermission(type, "write");
  const create = useSpaceAction({ permission: write });
  const browse = useSpacesFor({ permission: spacePackagePermission(type, "activate") });
  const space = create.spaceId;
  // Granted in the space the actions act in, never in the address's: under « Tous les espaces »
  // the address names none, and the organization's set holds no package write.
  const canCreate = create.offered && space !== null;
  const creation = useCreationHandoff(type, canCreate);
  const [importing, setImporting] = useState(false);

  const createAction: MenuAction = {
    id: "create",
    label: createLabel,
    icon: Plus,
    onSelect: () => create.run(() => creation.open()),
    hidden: !create.offered,
    disabled: !create.ready,
    reason: create.reason,
  };
  const actionsMenu = (
    <PageActionsMenu
      inPageSpace="menu"
      primary={
        org
          ? {
              id: "catalogue",
              label: t("settings:catalogue.browse"),
              icon: LibraryBig,
              to: catalogueHref(org, type),
              hidden: !browse.offered,
            }
          : undefined
      }
      actions={[
        {
          id: "import",
          label: t("common:nav.import"),
          icon: Upload,
          onSelect: () => create.run(() => setImporting(true)),
          hidden: !create.offered,
          disabled: !create.ready,
          reason: create.reason,
        },
        createAction,
      ]}
    />
  );
  return {
    canCreate,
    creation,
    importing,
    setImporting,
    createAction,
    actionsMenu,
    space,
  };
}
