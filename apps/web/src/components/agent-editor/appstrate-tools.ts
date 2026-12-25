// SPDX-License-Identifier: Apache-2.0

/**
 * The tools of `@appstrate/platform` that act in Appstrate with the rights of the person a run
 * serves: how the editor words each, in the order it lists them. « Select all » leaves them out,
 * as the runtime's `"*"` does.
 */

import { APPSTRATE_TOOL_NAMES, type AppstrateToolName } from "@appstrate/core/integration";
import type { ToolCatalogEntry } from "../../lib/integration-tool-policy";

export const APPSTRATE_TOOL_KEYS = {
  get_me: {
    title: "agentEditor.integrations.appstrateTools.getMe.title",
    description: "agentEditor.integrations.appstrateTools.getMe.description",
  },
  search: {
    title: "agentEditor.integrations.appstrateTools.search.title",
    description: "agentEditor.integrations.appstrateTools.search.description",
  },
  describe: {
    title: "agentEditor.integrations.appstrateTools.describe.title",
    description: "agentEditor.integrations.appstrateTools.describe.description",
  },
  invoke_operation: {
    title: "agentEditor.integrations.appstrateTools.invokeOperation.title",
    description: "agentEditor.integrations.appstrateTools.invokeOperation.description",
  },
  call_integration_tool: {
    title: "agentEditor.integrations.appstrateTools.callIntegrationTool.title",
    description: "agentEditor.integrations.appstrateTools.callIntegrationTool.description",
  },
  list_files: {
    title: "agentEditor.integrations.appstrateTools.listFiles.title",
    description: "agentEditor.integrations.appstrateTools.listFiles.description",
  },
  read: {
    title: "agentEditor.integrations.appstrateTools.read.title",
    description: "agentEditor.integrations.appstrateTools.read.description",
  },
  validate_package_file: {
    title: "agentEditor.integrations.appstrateTools.validatePackageFile.title",
    description: "agentEditor.integrations.appstrateTools.validatePackageFile.description",
  },
  import_package_file: {
    title: "agentEditor.integrations.appstrateTools.importPackageFile.title",
    description: "agentEditor.integrations.appstrateTools.importPackageFile.description",
  },
} as const satisfies Record<AppstrateToolName, { title: string; description: string }>;

/** The Appstrate tools of the platform integration's catalog, in the editor's order. */
export function appstrateTools(
  catalog: readonly ToolCatalogEntry[],
): (ToolCatalogEntry & { name: AppstrateToolName })[] {
  return APPSTRATE_TOOL_NAMES.flatMap((name) => {
    const tool = catalog.find((entry) => entry.name === name);
    return tool ? [{ ...tool, name }] : [];
  });
}
