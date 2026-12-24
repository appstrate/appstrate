// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { asRecord } from "@appstrate/core/safe-json";
import type { Translate } from "@appstrate/ui/components/ui-labels";

/** Companion of `?create=agent`: the integration the new agent starts with. */
export const CREATE_INTEGRATION_PARAM = "integration";

/** Companion of `?create=<type>` in « Tous les espaces »: the space the creation acts in, chosen at the click. */
export const CREATE_SPACE_PARAM = "in";

/** `<agents list>?create=agent&integration=<id>`: the agent creation hand-off, the integration preselected. */
export function agentCreationWithIntegrationPath(
  agentsAddress: string,
  integrationId: string,
): string {
  const params = new URLSearchParams({
    create: "agent",
    [CREATE_INTEGRATION_PARAM]: integrationId,
  });
  return `${agentsAddress}?${params}`;
}

export type CreationResource = "agent" | "skill" | "integration";
export type CreationPromptTranslate = Translate<Record<string, string>>;

/** The agent a new conversation opens on: its package, and the space it acts in. */
export interface ChatHandoffAgent {
  packageId: string;
  spaceId: string;
}

/** What a page hands to the message box of a new conversation, each part on its own. */
export interface ChatHandoff {
  draft?: string;
  agent?: ChatHandoffAgent;
  /** The new conversation an entry still stands for, once its agent was taken from it (`useChatHandoff`). */
  newChatKey?: string;
}

/** The navigation state that carries `handoff` to the chat; {@link readChatHandoff} reads it. */
export function chatHandoffState({ draft, agent, newChatKey }: ChatHandoff): object {
  return {
    ...(draft && { composerDraft: draft }),
    ...(agent && { composerAgent: agent }),
    ...(newChatKey && { newChatKey }),
  };
}

const chatHandoffAgentSchema = z.object({
  packageId: z.string().min(1),
  spaceId: z.string().min(1),
});

export function readChatHandoff(state: unknown): ChatHandoff {
  const { composerDraft, composerAgent, newChatKey } = asRecord(state);
  return {
    draft: typeof composerDraft === "string" && composerDraft.trim() ? composerDraft : undefined,
    agent: chatHandoffAgentSchema.safeParse(composerAgent).data,
    newChatKey: typeof newChatKey === "string" ? newChatKey : undefined,
  };
}

export function buildChatCreationDraft(
  resource: CreationResource,
  t: CreationPromptTranslate,
  /** Named by its display name AND its id: two integrations may share a name. */
  integration?: { id: string; name: string },
): string {
  const draft = t(`creation.chat.draft.${resource}`);
  if (resource !== "agent" || !integration) return draft;
  return `${draft} ${t("creation.chat.draft.withIntegration", { name: integration.name, id: integration.id })}`;
}
