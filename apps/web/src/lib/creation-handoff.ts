// SPDX-License-Identifier: Apache-2.0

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

export function chatDraftNavigationState(prompt: string): { composerDraft: string } {
  return { composerDraft: prompt };
}

export function readChatComposerDraft(state: unknown): string | undefined {
  if (!state || typeof state !== "object" || !("composerDraft" in state)) return undefined;
  const draft = (state as { composerDraft?: unknown }).composerDraft;
  return typeof draft === "string" && draft.trim() ? draft : undefined;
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
