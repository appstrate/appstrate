// SPDX-License-Identifier: Apache-2.0

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LibraryBig, Plus, Upload } from "lucide-react";
import type { PackageType } from "@appstrate/core/validation";
import { packagePermission, spacePackagePermission } from "@appstrate/core/permissions";
import { PageActionsMenu } from "../components/page-actions-menu";
import { deedEntry, spacesDeed } from "../components/space-deed";
import type { StepChoiceSpace } from "../components/space-step-dialog";
import { catalogueHref } from "../lib/catalogue-link";
import type { MenuAction } from "../lib/menu-action";
import { useCreationHandoff } from "./use-creation-handoff";
import { useOrgSlug } from "./use-scope";
import { useSpaceAction, useSpacesFor } from "./use-space-action";

/**
 * A package index's deeds (browse, import, create). « Créer » acts in a space chosen at the click
 * across spaces (`create.step`, render it beside the actions), then opens the creation chooser
 * there (`creation.space`); « Importer » hands the spaces that may import to its dialog, which
 * asks for one when there are several. Derived, never remembered: no opening inherits an earlier
 * one's.
 */
export function usePackageIndexActions(type: PackageType, createLabel: string) {
  const { t } = useTranslation(["settings", "common"]);
  const org = useOrgSlug();
  const createTitle: Record<PackageType, () => string> = {
    agent: () => t("createStep.agent"),
    skill: () => t("createStep.skill"),
    integration: () => t("createStep.integration"),
  };
  const create = useSpaceAction({ permission: packagePermission(type, "write") }, undefined, {
    step: { title: createTitle[type](), confirm: t("createStep.confirm") },
  });
  const browse = useSpacesFor({ permission: spacePackagePermission(type, "activate") });
  const creation = useCreationHandoff(type, create.targets);
  const [importing, setImporting] = useState<readonly StepChoiceSpace[] | null>(null);

  const createAction: MenuAction = {
    id: "create",
    label: createLabel,
    icon: Plus,
    onSelect: () => create.run(creation.open),
    hidden: !create.offered,
    disabled: !create.ready || create.pending,
  };
  const actionsMenu = (
    <PageActionsMenu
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
          ...deedEntry(spacesDeed(create.targets, setImporting)),
        },
        createAction,
      ]}
    />
  );
  return {
    canCreate: create.offered,
    creation,
    /** The spaces the open import may write in, `null` while it is closed. */
    importing,
    setImporting,
    /** The import the creation chooser leads to, in the space it was opened for. */
    importIn: (spaceId: string) =>
      setImporting(create.targets.filter((target) => target.id === spaceId)),
    createAction,
    actionsMenu,
    step: create.step,
  };
}
