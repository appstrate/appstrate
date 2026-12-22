// SPDX-License-Identifier: Apache-2.0

import { FolderInput } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { useSharedFromText } from "../hooks/use-shared-from-text";

/**
 * {@link useSharedFromText} under a provenance icon, the text in a tooltip.
 */
export function PackageSharedFrom({
  homeSpaceId,
  system,
}: {
  homeSpaceId: string | null | undefined;
  system: boolean;
}) {
  const text = useSharedFromText(homeSpaceId, system);
  if (!text) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span tabIndex={0} className="text-muted-foreground relative z-10 shrink-0" />}
      >
        <FolderInput className="size-3.5" role="img" aria-label={text} />
      </TooltipTrigger>
      <TooltipContent>{text}</TooltipContent>
    </Tooltip>
  );
}
