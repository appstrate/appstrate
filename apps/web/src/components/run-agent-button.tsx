// SPDX-License-Identifier: Apache-2.0

import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Play } from "lucide-react";
import { cn } from "@appstrate/ui/cn";
import { PendingButton } from "@/components/app-ui/pending-button";
import { DisabledReasonTooltip } from "./disabled-reason-tooltip";
import { useAgentRun, type AgentLaunch } from "../hooks/use-agent-run";
import { ownClick } from "../lib/own-click";

export interface AgentButtonLook extends Pick<
  ComponentProps<typeof PendingButton>,
  "variant" | "size" | "className"
> {
  showLabel?: boolean;
  /** The label's own: a header folds it (`TOOLBAR_PHONE_LABEL`). */
  labelClassName?: string;
}

export function RunAgentButton({
  variant = "default",
  size = "default",
  className,
  showLabel = false,
  labelClassName,
  ...launch
}: AgentLaunch & AgentButtonLook) {
  const { t } = useTranslation("agents");
  const run = useAgentRun(launch);
  const runLabel = t("detail.run");
  if (!run.offered) return null;

  return (
    <>
      <DisabledReasonTooltip reason={run.blockedReason}>
        <PendingButton
          variant={variant}
          size={size}
          className={cn("relative", className)}
          data-testid="run-agent-button"
          onClick={ownClick(run.start)}
          pending={run.pending}
          disabled={run.disabled}
          title={run.blockedReason ? undefined : runLabel}
          aria-label={showLabel ? undefined : runLabel}
        >
          {!run.pending && (
            <Play className={cn(showLabel && variant === "outline" && "text-primary")} />
          )}
          {showLabel && <span className={labelClassName}>{runLabel}</span>}
          {/* Integration connections aren't ready: a warning, the button stays clickable and the
              click recovers through the modal. */}
          {launch.knownRefusal && (
            <span
              className="absolute -top-1 -right-1 flex size-3"
              data-testid="run-connection-warning"
              title={t("detail.connectionWarning")}
            >
              <span className="bg-warning ring-background size-3 rounded-full ring-2" />
            </span>
          )}
        </PendingButton>
      </DisabledReasonTooltip>
      {run.dialogs}
    </>
  );
}
