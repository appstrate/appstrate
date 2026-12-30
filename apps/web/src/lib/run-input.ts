// SPDX-License-Identifier: Apache-2.0

import type { AgentDetail } from "@appstrate/shared-types";
import { isNeverPublishedForReader } from "../hooks/use-agent-readiness";
import { hasInputFields } from "./agent-input";

/** Whether « Lancer » asks for something first: a message, or a parameter. */
export const hasLaunchForm = (agent: Pick<AgentDetail, "message" | "input">): boolean =>
  !!agent.message || hasInputFields(agent.input);

/** A requested run opens the input form only where a click on the button would. */
export function runInputOpens({
  requested,
  disabled,
  canRun,
  detail,
}: {
  requested: boolean;
  disabled: boolean;
  canRun: boolean;
  detail: AgentDetail | undefined;
}): boolean {
  return (
    requested &&
    !disabled &&
    canRun &&
    !!detail &&
    !isNeverPublishedForReader(detail) &&
    hasLaunchForm(detail)
  );
}
