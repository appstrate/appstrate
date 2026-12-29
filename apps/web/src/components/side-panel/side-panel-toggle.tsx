// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { PanelRightIcon } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { Button } from "@appstrate/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { sidePanelToggleId } from "./panel-frame";

/** The shell header's button that opens a side panel: nothing while it is open, which closes itself. */
export function SidePanelToggle({
  panelId,
  open,
  label,
  lead,
  onOpen,
}: {
  panelId: string;
  open: boolean;
  label: string;
  /** What the closed panel has to say, before the icon. */
  lead?: ReactNode;
  onOpen: () => void;
}) {
  if (open) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            id={sidePanelToggleId(panelId)}
            type="button"
            variant="ghost"
            size={lead ? "sm" : "icon-sm"}
            className={cn(lead && "gap-1.5 px-2")}
            aria-label={label}
            aria-expanded={false}
            aria-controls={panelId}
            onClick={onOpen}
          />
        }
      >
        {lead}
        <PanelRightIcon />
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
