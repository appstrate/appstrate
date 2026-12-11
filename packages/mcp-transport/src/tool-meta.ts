// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * MCP tool-descriptor `_meta` keys that are first-party claims rather than general-purpose
 * metadata: the integration tool an exposed descriptor serves, and the two capability markers of
 * the `api_call` / `api_upload` tools, reserved to the platform. `sanitiseToolDescriptor`
 * strips all three from every untrusted descriptor, so a third-party MCP server cannot forge one,
 * and they never enter a tool's fingerprint.
 *
 * Reverse-DNS namespaced per AFPS §2.2, matching `UPSTREAM_META_KEY`.
 */

import type { ToolIntegration } from "@appstrate/core/integration";

/** `_meta` key reserved to the platform's credential-injecting `api_call` tool. */
export const API_CALL_TOOL_META_KEY = "dev.appstrate/api-call";

/** `_meta` key reserved to the platform's resumable `api_upload` tool. */
export const API_UPLOAD_TOOL_META_KEY = "dev.appstrate/api-upload";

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
