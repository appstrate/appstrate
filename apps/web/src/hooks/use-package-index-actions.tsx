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
import { usePermissions } from "./use-permissions";
import { useOrgSlug } from "./use-scope";
import { useSpaceAction, useSpacesFor } from "./use-space-action";

/**
 * A package index's deeds: browse the catalogue (the page's primary deed), import, create —
 * each a write on the type, offered where a space grants it and opened in the space the action
 * acts in. `space`: that space, the destination the page hands the chooser and the dialogs it
 * leads to: the working one, in « Tous les espaces » the page's when it grants the write (what
 * `create.run` acts in), else `null` (nothing to open). Derived, never remembered: a chooser
 * opened from its address (`?create=`) acts in it too, and no opening inherits an earlier one's.
 */
export function usePackageIndexActions(type: PackageType, createLabel: string) {
  const { t } = useTranslation(["settings", "common"]);
  const { can } = usePermissions();
  const org = useOrgSlug();
  const write = packagePermission(type, "write");
  const create = useSpaceAction({ permission: write });
  const browse = useSpacesFor({ permission: spacePackagePermission(type, "activate") });
  const canCreate = can(write);
  const creation = useCreationHandoff(type, canCreate);
  const [importing, setImporting] = useState(false);
  const space = create.spaceId;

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
