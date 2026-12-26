// SPDX-License-Identifier: Apache-2.0

/**
 * The tools of `@appstrate/platform` that act in Appstrate with the rights of the person a run
 * serves. « Select all » leaves them out, as the runtime's `"*"` does.
 */

import { APPSTRATE_TOOL_NAMES, type AppstrateToolName } from "@appstrate/core/integration";
import type { ToolCatalogEntry } from "../../lib/integration-tool-policy";

/** The Appstrate tools of the platform integration's catalog, in the editor's order. */
export function appstrateTools(
  catalog: readonly ToolCatalogEntry[],
): (ToolCatalogEntry & { name: AppstrateToolName })[] {
  return APPSTRATE_TOOL_NAMES.flatMap((name) => {
    const tool = catalog.find((entry) => entry.name === name);
    return tool ? [{ ...tool, name }] : [];
  });
}
