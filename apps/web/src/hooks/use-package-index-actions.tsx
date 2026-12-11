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
import { useActingHold, useSpaceAction, useSpacesFor, type ActingLease } from "./use-space-action";

/**
 * A package index's deeds: browse the catalogue (the page's primary deed), import, create —
 * each a write on the type, offered where a space grants it and opened in the space the action
 * entered (in « Tous les espaces », the page's). `creating`: the page's creation dialog, opened
 * from the chooser, is open — part of the same action.
 */
export function usePackageIndexActions(type: PackageType, createLabel: string, creating: boolean) {
  const { t } = useTranslation(["settings", "common"]);
  const { can } = usePermissions();
  const org = useOrgSlug();
  const write = packagePermission(type, "write");
  const create = useSpaceAction({ permission: write });
  const browse = useSpacesFor({ permission: spacePackagePermission(type, "activate") });
  const canCreate = can(write);
  const creation = useCreationHandoff(type, canCreate);
  const [importing, setImporting] = useState(false);
  // The chooser and the dialogs it leads to write in the space the action entered, while open.
  const acting = useActingHold(creation.isOpen || importing || creating);

  const createAction: MenuAction = {
    id: "create",
    label: createLabel,
    icon: Plus,
    onSelect: () =>
      create.run((lease) => {
        acting.hold(lease);
        creation.open();
      }),
    hidden: !create.offered,
    disabled: !create.ready,
    reason: create.reason,
  };
  const openImport = (lease: ActingLease) => {
    acting.hold(lease);
    setImporting(true);
  };
  const actionsMenu = (
    <PageActionsMenu
      inPageSpace="menu"
      primary={{
        id: "catalogue",
        label: t("settings:catalogue.browse"),
        icon: LibraryBig,
        to: org ? catalogueHref(org, type) : "/",
        hidden: !browse.offered || !org,
      }}
      actions={[
        {
          id: "import",
          label: t("common:nav.import"),
          icon: Upload,
          onSelect: () => create.run(openImport),
          hidden: !create.offered,
          disabled: !create.ready,
          reason: create.reason,
        },
        createAction,
      ]}
    />
  );
  return { canCreate, creation, importing, setImporting, createAction, actionsMenu };
}
