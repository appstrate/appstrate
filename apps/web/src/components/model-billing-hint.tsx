// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import type { OrgModelInfo } from "../hooks/use-models";

/**
 * Who pays for a model, for the caller, as a muted note beside the model a run
 * will use. Renders nothing for an organization credential: that is the common
 * case, and naming it would be noise. `null` means no connection serves the
 * model for the caller (on either side), so the run or chat is refused.
 */
export function ModelBillingHint({ billedTo }: { billedTo: OrgModelInfo["billed_to"] }) {
  const { t } = useTranslation("settings");
  if (billedTo === "user") {
    return <span className="text-muted-foreground text-xs">{t("providers.type.personalKey")}</span>;
  }
  if (billedTo === null) {
    return (
      <span className="text-muted-foreground text-xs">{t("modelPicker.reason.unserved")}</span>
    );
  }
  return null;
}
