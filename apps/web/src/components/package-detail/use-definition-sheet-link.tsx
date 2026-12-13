// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useSheetPath } from "../../hooks/use-scope";
import { useSheetOpens } from "../../hooks/use-sheet-opens";
import { RoleLimitNotice } from "../role-limit-notice";

/** What the sheet asks of the role: the catalogue's floor. */
const SHEET_READ = ["spaces:read"];

/**
 * A Studio page's Definition card's way to the package's sheet: « Voir le package » in its header
 * for a reader the sheet opens for, else, once that is known, what the role refuses where the link
 * would be. The agent's and the skill's cards, and their skeletons, draw both from here.
 */
export function useDefinitionSheetLink(packageId: string | undefined) {
  const { t } = useTranslation("agents");
  const sheet = useSheetPath();
  const { opens, settled } = useSheetOpens();
  const open = !!packageId && opens(packageId);
  return {
    headerAction:
      open && packageId
        ? { label: t("detail.overview.viewPackage"), to: sheet(packageId) }
        : undefined,
    refusal: settled && !open && (
      <div className="border-t p-4">
        <RoleLimitNotice
          refusal={{ refusal: "agents:detail.roleLimit.section", needs: SHEET_READ }}
        />
      </div>
    ),
  };
}
