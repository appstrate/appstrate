// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { useResetToolSpaceBlocks, type ToolSpaceBlocks } from "../../hooks/use-org-integrations";
import { formatDateField } from "../../lib/format-date";
import { OverridesPill } from "../settings/overrides-pill";

/**
 * Under a tool in « Tous les espaces », the team spaces blocking it on their own: « Bloqué dans
 * N espaces », opening each space with who blocked it and when, and « Rétablir » where the reader
 * configures the integration there, which lifts that space's block.
 */
export function ToolSpaceBlocksPill({
  packageId,
  toolName,
  spaces,
  organization,
  nameOf,
}: {
  packageId: string;
  toolName: string;
  spaces: ToolSpaceBlocks;
  /** The tool's status for the organization, named as its badge names it. */
  organization: string;
  nameOf: (userId: string) => string | null;
}) {
  const { t } = useTranslation("agents");
  const reset = useResetToolSpaceBlocks(packageId, toolName);
  return (
    <OverridesPill
      type="integration"
      overrides={spaces}
      organization={{ value: null, label: organization }}
      format={({ blocked_by, blocked_at }) => {
        const date = formatDateField(blocked_at, "date");
        const by = blocked_by ? nameOf(blocked_by) : null;
        return t("integrationTools.spaceBlock.label", {
          detail: by
            ? t("integrationTools.status.blockedBy", { name: by, date })
            : t("integrationTools.status.blockedOn", { date }),
        });
      }}
      same={() => false}
      summaryKey="levelOverrides.toolBlockedIn"
      reset={reset}
    />
  );
}
