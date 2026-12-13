// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The MCP tool-descriptor `_meta` key that is a first-party claim rather than general-purpose
 * metadata: the integration tool an exposed descriptor serves. `sanitiseToolDescriptor` strips it
 * from every untrusted descriptor, so a third-party MCP server cannot forge it, and it never enters
 * a tool's fingerprint.
 *
 * Reverse-DNS namespaced per AFPS §2.2, matching `UPSTREAM_META_KEY`.
 */

import type { ToolIntegration } from "@appstrate/core/integration";

/** Anything carrying an optional MCP `_meta` bag (a tool descriptor). */
type ToolMetaCarrier = { _meta?: Record<string, unknown> | undefined };

function readMarkerField(tool: ToolMetaCarrier, key: string, field: string): string | undefined {
  const payload = tool._meta?.[key];
  if (!payload || typeof payload !== "object") return undefined;
  const value = (payload as Record<string, unknown>)[field];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * `_meta` key naming the integration tool an exposed descriptor serves, since the exposed name is
 * lossy. Written by `withToolIntegration`; stripped from untrusted descriptors.
 */
export const TOOL_INTEGRATION_META_KEY = "dev.appstrate/integration";

/** The payload of {@link TOOL_INTEGRATION_META_KEY}; an empty field reads as absent. */
export function readToolIntegration(tool: ToolMetaCarrier): ToolIntegration | undefined {
  const id = readMarkerField(tool, TOOL_INTEGRATION_META_KEY, "id");
  const name = readMarkerField(tool, TOOL_INTEGRATION_META_KEY, "tool");
  if (id === undefined || name === undefined) return undefined;
  const title = readMarkerField(tool, TOOL_INTEGRATION_META_KEY, "title");
  return { id, tool: name, ...(title !== undefined ? { title } : {}) };
}
