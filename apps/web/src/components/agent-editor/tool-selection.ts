// SPDX-License-Identifier: Apache-2.0

/** An integration's tool selection, as text and as the picker changes it, kept DOM-free for unit tests. */

import { apiUploadToolNameFor } from "@appstrate/core/integration";
import type { ResourceEntry } from "@appstrate/shared-types";
import { isUsableToolStatus } from "../../lib/integration-tool-policy";
import type { ToolStatus } from "../../lib/tool-status";

/** The tools an agent is allowed of an integration, on one line. */
export function toolsSummary(tools: ResourceEntry["tools"], t: (key: string) => string): string {
  if (tools === undefined) return t("agents:editor.toolsDefault");
  if (tools === "*") return t("agents:editor.toolsAll");
  return tools.length === 0 ? t("agents:editor.toolsNone") : tools.join(", ");
}

/**
 * What « Tout sélectionner » may add: the usable tools, plus the ones already selected, which stay
 * toggleable so they can be dropped. The checkbox of a saved tool dropped since stays enabled too
 * (to take it back); this bulk action never re-adds it.
 */
export function selectableNativeToolNames(
  catalog: readonly { name: string; status?: ToolStatus }[],
  selected: ReadonlySet<string>,
): string[] {
  return catalog
    .filter((tool) => isUsableToolStatus(tool.status) || selected.has(tool.name))
    .map((tool) => tool.name);
}

/**
 * `separateToolNames`: the tools the picker draws outside its table, which a bulk action leaves as
 * they are. Stale names are dropped on purpose: it must not keep capabilities the catalog can no
 * longer show.
 */
export function replaceNativeToolSelection(
  selection: readonly string[],
  nativeToolNames: readonly string[],
  separateToolNames: ReadonlySet<string>,
  selectAll: boolean,
): string[] {
  const preserved = selection.filter((name) => separateToolNames.has(name));
  return selectAll ? [...preserved, ...nativeToolNames] : preserved;
}

/** True when the api_call row's effective capability is currently granted. */
export function isApiCallToolSelectionEnabled(
  selection: ReadonlySet<string>,
  apiCallToolName: string,
  syntheticUploadToolNames: ReadonlySet<string>,
): boolean {
  if (selection.has(apiCallToolName)) return true;
  const companion = apiUploadToolNameFor(apiCallToolName);
  return syntheticUploadToolNames.has(companion) && selection.has(companion);
}

/**
 * Toggles an api_call tool and its `api_upload` companion as one unit, mirroring the spawn resolver
 * (which grants both from either name). The companion joins only when it is in the visible synthetic
 * set — never write a native or hidden tool merely because it shares the `api_upload` name.
 */
export function toggleApiCallToolSelection(
  selection: readonly string[],
  apiCallToolName: string,
  syntheticUploadToolNames: ReadonlySet<string>,
): string[] {
  const companion = apiUploadToolNameFor(apiCallToolName);
  const pair = syntheticUploadToolNames.has(companion)
    ? [apiCallToolName, companion]
    : [apiCallToolName];
  // A hand-edited half-selection counts as ON, so the next click revokes the whole capability.
  if (pair.some((name) => selection.includes(name))) {
    return selection.filter((t) => !pair.includes(t));
  }
  return [...selection, ...pair.filter((t) => !selection.includes(t))];
}
