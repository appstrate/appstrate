// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { Maximize2Icon, Minimize2Icon, XIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ArtifactAction } from "@appstrate/ui/components/artifact";
import { Button } from "@appstrate/ui/components/button";
import { Separator } from "@appstrate/ui/components/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@appstrate/ui/components/tooltip";
import { usePanelFrame, type PanelFrame } from "./panel-frame";

/** One button for both ways, so it keeps the focus as it turns into the other. */
function EnlargeButton({
  enlarged,
  onEnlargedChange,
}: {
  enlarged: boolean;
  onEnlargedChange: NonNullable<PanelFrame["onEnlargedChange"]>;
}) {
  const { t } = useTranslation("common");
  const label = enlarged ? t("sidePanel.reduce") : t("sidePanel.enlarge");
  const Icon = enlarged ? Minimize2Icon : Maximize2Icon;
  return (
    <Tooltip disabled={enlarged}>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={enlarged ? "outline" : "ghost"}
            size={enlarged ? "sm" : "icon-sm"}
            className={
              enlarged
                ? "desktop-pointer:h-8 mr-1 h-11"
                : "text-muted-foreground hover:text-foreground"
            }
            aria-label={label}
            onClick={() => onEnlargedChange(!enlarged)}
          />
        }
      >
        <Icon />
        {enlarged ? label : null}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The panel's top band, level with the shell's header: what the panel is about while it covers the
 * page's title, the tabs or the way back (`children`), then the page's `actions`, Enlarge and Close.
 */
export function PanelBand({ children, actions }: { children: ReactNode; actions?: ReactNode }) {
  const { t } = useTranslation("common");
  const frame = usePanelFrame();
  return (
    <div className="h-header flex shrink-0 items-center gap-2 border-b px-2">
      {frame?.enlarged ? (
        <>
          <div className="flex max-w-1/2 min-w-0 items-center gap-2 pl-2 text-base font-semibold">
            {frame.subject}
          </div>
          <Separator orientation="vertical" className="mx-1 h-5" />
        </>
      ) : null}
      <div className="flex min-w-0 flex-1 items-center">{children}</div>
      <div className="flex shrink-0 items-center">
        {actions}
        {frame?.onEnlargedChange ? (
          <EnlargeButton enlarged={frame.enlarged} onEnlargedChange={frame.onEnlargedChange} />
        ) : null}
        {frame ? (
          <ArtifactAction icon={XIcon} label={t("sidePanel.close")} onClick={frame.onClose} />
        ) : null}
      </div>
    </div>
  );
}
