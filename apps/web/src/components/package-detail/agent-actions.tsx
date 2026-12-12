// SPDX-License-Identifier: Apache-2.0

import { PackageActionsMenu } from "./package-actions-menu";
import { useAgentActions } from "./use-agent-actions";

/** The agent Studio page's Actions menu (`useAgentActions`) and the dialogs it opens. */
export function AgentActions({ packageId }: { packageId: string }) {
  const { sections, dialogs } = useAgentActions(packageId);
  return <PackageActionsMenu sections={sections} dialogs={dialogs} />;
}
