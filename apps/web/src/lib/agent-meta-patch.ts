// SPDX-License-Identifier: Apache-2.0

import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import { asRecord } from "@appstrate/core/safe-json";
import { AGENT_INTERACTION_META_KEY, AGENT_UI_META_KEY } from "@appstrate/core/validation";

/**
 * The manifest patch (`updateManifest`'s shallow merge) that writes one `field` of the object held
 * under `_meta[metaKey]`, everything else in `_meta` kept as it is. `null` removes the field and
 * prunes the objects it leaves empty: `undefined` clears a key through the merge.
 */
function agentMetaPatch(
  manifest: Record<string, unknown>,
  metaKey: string,
  field: string,
  value: string | Record<string, unknown> | null,
): { _meta: Record<string, unknown> | undefined } {
  const meta = { ...asRecord(manifest._meta) };
  const entry = { ...asRecord(meta[metaKey]) };

  if (value === null) delete entry[field];
  else entry[field] = value;

  if (Object.keys(entry).length > 0) meta[metaKey] = entry;
  else delete meta[metaKey];

  return { _meta: Object.keys(meta).length > 0 ? meta : undefined };
}

/**
 * What the appearance picker changed, and nothing else: the manifest `icon`, and the `color` under
 * `_meta[AGENT_UI_META_KEY]` (`neutral` is a colour, written like any other).
 */
export function agentAppearancePatch(
  manifest: Record<string, unknown>,
  next: { icon?: string | null; color?: string | null },
): Record<string, unknown> {
  return {
    ...(next.icon !== undefined && { icon: next.icon ?? undefined }),
    ...(next.color !== undefined &&
      agentMetaPatch(manifest, AGENT_UI_META_KEY, "color", next.color)),
  };
}

/**
 * Declares the message the agent takes; `null` declares none. An option that is off is left out, and
 * a member of the declaration this version does not read stays as it is.
 */
export function agentMessagePatch(
  manifest: Record<string, unknown>,
  message: AgentMessageDeclaration | null,
): Record<string, unknown> {
  const declared = asRecord(asRecord(manifest._meta)[AGENT_INTERACTION_META_KEY]).message;
  return agentMetaPatch(
    manifest,
    AGENT_INTERACTION_META_KEY,
    "message",
    message && {
      ...asRecord(declared),
      required: message.required || undefined,
      attachments: message.attachments || undefined,
    },
  );
}

/** Names the input field that holds what a person says to the agent; `null` names none. */
export function agentMessageFieldPatch(
  manifest: Record<string, unknown>,
  name: string | null,
): Record<string, unknown> {
  return agentMetaPatch(manifest, AGENT_INTERACTION_META_KEY, "message_field", name);
}
