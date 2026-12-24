// SPDX-License-Identifier: Apache-2.0

import { asRecord } from "@appstrate/core/safe-json";
import {
  AGENT_INTERACTION_META_KEY,
  AGENT_UI_META_KEY,
  type AgentInteractionMode,
} from "@appstrate/core/validation";

/**
 * The manifest patch (`updateManifest`'s shallow merge) that writes one `field` of the object held
 * under `_meta[metaKey]`, everything else in `_meta` kept as it is. `null` removes the field and
 * prunes the objects it leaves empty: `undefined` clears a key through the merge.
 */
function agentMetaPatch(
  manifest: Record<string, unknown>,
  metaKey: string,
  field: string,
  value: string | null,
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
 * What the appearance picker changed: the manifest `icon`, and the `color` under
 * `_meta[AGENT_UI_META_KEY]` (`neutral` is a colour, written like any other). Only the fields that
 * changed are in the patch.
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

/** The agent's mark, the `mode` under `_meta[AGENT_INTERACTION_META_KEY]`; `null` takes it off. */
export function agentInteractionPatch(
  manifest: Record<string, unknown>,
  mode: AgentInteractionMode | null,
): Record<string, unknown> {
  return agentMetaPatch(manifest, AGENT_INTERACTION_META_KEY, "mode", mode);
}
