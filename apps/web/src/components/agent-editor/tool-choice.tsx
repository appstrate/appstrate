// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import type { ToolCatalogEntry } from "../../lib/integration-tool-policy";
import { unavailableReason } from "../../lib/tool-unavailable-reason";

/**
 * A tool the picker words itself, on one line of its own. Blocked, the run goes without it: it
 * cannot be added, a kept selection can be removed, and the reason is under it.
 */
export function ToolChoice({
  tool,
  label,
  description,
  checked,
  onToggle,
  spaceName,
  testId,
}: {
  tool: Pick<ToolCatalogEntry, "name" | "status" | "block_level">;
  label: ReactNode;
  description: string;
  checked: boolean;
  onToggle: () => void;
  /** The space the statuses are read in, named when it is not the reader's current one. */
  spaceName: string | undefined;
  testId: string;
}) {
  const { t } = useTranslation("settings");
  const blocked = tool.status === "blocked";
  return (
    <label className="flex cursor-pointer items-start gap-2">
      <Checkbox
        checked={checked}
        disabled={blocked && !checked}
        onCheckedChange={onToggle}
        data-testid={testId}
      />
      <span className="flex min-w-0 flex-col">
        <span className="text-xs font-medium">{label}</span>
        <span className="text-muted-foreground text-[11px]">{description}</span>
        {blocked && (
          <span
            className="text-muted-foreground text-[11px]"
            data-testid={`tool-reason-${tool.name}`}
          >
            {unavailableReason(tool, undefined, spaceName ?? t("agents:packageTools.thisSpace"), t)}
          </span>
        )}
      </span>
    </label>
  );
}
