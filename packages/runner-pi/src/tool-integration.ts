// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The integration tool behind a Pi tool, and how its calls are shown. Pi reports a call by name
 * only, but its session keeps the registered definition object (`getToolDefinition`), so both are
 * keyed on it.
 */

import type { ToolIntegration } from "@appstrate/core/integration";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";
import type { ExtensionAPI } from "./pi-sdk.ts";

type ToolDefinition = Parameters<ExtensionAPI["registerTool"]>[0];

/** How a call with `args` is shown in the transcript; `undefined` when it is not known. */
export type ToolPresenter = (args: Record<string, unknown>) => ToolPresentation | undefined;

interface RegisteredTool {
  integration?: ToolIntegration;
  present?: ToolPresenter;
}

const registered = new WeakMap<object, RegisteredTool>();

/** `pi.registerTool(definition)`, recording the integration tool it exposes and its presenter. */
export function registerIntegrationTool(
  pi: ExtensionAPI,
  integration: ToolIntegration | undefined,
  definition: ToolDefinition,
  present?: ToolPresenter,
): void {
  if (integration !== undefined || present !== undefined) {
    registered.set(definition, {
      ...(integration !== undefined ? { integration } : {}),
      ...(present !== undefined ? { present } : {}),
    });
  }
  pi.registerTool(definition);
}

export function integrationOf(definition: object | undefined): ToolIntegration | undefined {
  return definition === undefined ? undefined : registered.get(definition)?.integration;
}

/**
 * How a call of the tool `definition` with `args` is shown: its presenter's answer, else, for an
 * integration's tool, that tool by its title there under its integration.
 */
export function presentationOf(
  definition: object | undefined,
  args: unknown,
): ToolPresentation | undefined {
  const tool = definition === undefined ? undefined : registered.get(definition);
  if (!tool) return undefined;
  const presented = tool.present?.(
    args !== null && typeof args === "object" ? (args as Record<string, unknown>) : {},
  );
  if (presented || !tool.integration) return presented;
  return {
    call: "remote_tool",
    title: tool.integration.title ?? tool.integration.tool,
    subject: { kind: "integration", id: tool.integration.id },
  };
}
