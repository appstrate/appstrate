// SPDX-License-Identifier: Apache-2.0

import { useTranslation } from "react-i18next";
import { MessageSquare } from "lucide-react";
import { Button } from "@appstrate/ui/components/button";
import { cn } from "@appstrate/ui/cn";
import type { AgentTalk } from "../lib/agent-discuss";
import { useAgentDiscuss } from "../hooks/use-agent-discuss";
import type { AgentLaunch } from "../hooks/use-agent-run";
import { ownClick } from "../lib/own-click";
import { RunAgentButton, type AgentButtonLook } from "./run-agent-button";

/**
 * An agent's main button, the same wherever one is drawn: « Discuter » where the chat can be opened
 * on it (`discussSpaces`), else « Lancer ».
 */
export function AgentMainButton({
  interactionMode,
  published,
  ...run
}: Omit<AgentTalk, "spaceIds"> & AgentLaunch & AgentButtonLook) {
  const { t } = useTranslation("agents");
  const discuss = useAgentDiscuss({
    packageId: run.packageId,
    displayName: run.displayName ?? run.packageId,
    ownerSpaceId: run.ownerSpaceId,
    interactionMode,
    published,
    spaceIds: run.spaceIds,
  });
  if (!discuss.offered) return <RunAgentButton {...run} />;
  const { variant = "default", size = "default", className, showLabel = false } = run;
  const label = t("detail.discuss");
  return (
    <>
      <Button
        variant={variant}
        size={size}
        className={className}
        data-testid="discuss-agent-button"
        onClick={ownClick(discuss.start)}
        disabled={discuss.disabled}
        title={label}
        aria-label={showLabel ? undefined : label}
      >
        <MessageSquare className={cn(showLabel && variant === "outline" && "text-primary")} />
        {showLabel && label}
      </Button>
      {discuss.step}
    </>
  );
}
