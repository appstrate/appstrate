// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Several connections of one integration in a run: each upstream tool is exposed once, with a
 * required `connection` parameter naming the connection the call acts on. Shared by every host that
 * routes a run's tools (the sidecar's McpHost, the platform's in-process tool sources).
 */

import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { sanitiseTextField } from "./sanitize.ts";

/** Reserved: a tool that declares it cannot sit in a namespace served by several connections. */
export const CONNECTION_PARAM = "connection";

const CONNECTION_DESCRIPTION_PREFIX = "Connection to use for this call. ";
/** Above the longest legitimate list (20 connections × 80-unit label + 254-byte account id ≈ 10 KiB). */
const CONNECTION_DESCRIPTION_MAX_BYTES = 12 * 1024;

/**
 * A tool's routes, keyed by connection label. `null` keys only a connect run's sole upstream,
 * which never gains a sibling route.
 */
type ConnectionRoutes = ReadonlyMap<string | null, { accountId: string | null }>;

/** Whether `descriptor` declares the reserved {@link CONNECTION_PARAM} itself. */
export function declaresConnectionParam(descriptor: Tool): boolean {
  const properties = (descriptor.inputSchema as { properties?: Record<string, unknown> })
    .properties;
  return properties !== undefined && Object.hasOwn(properties, CONNECTION_PARAM);
}

/** The labels a call may select, in route order. */
export function connectionLabels(routes: ReadonlyMap<string | null, unknown>): string[] {
  return [...routes.keys()].filter((key): key is string => key !== null);
}

/** `descriptor` with the required {@link CONNECTION_PARAM}, one enum value per route. */
export function withConnectionParam(descriptor: Tool, routes: ConnectionRoutes): Tool {
  const labels = connectionLabels(routes);
  const schema = descriptor.inputSchema as unknown as Record<string, unknown>;
  const properties = { ...((schema.properties as Record<string, unknown> | undefined) ?? {}) };
  properties[CONNECTION_PARAM] = {
    type: "string",
    // Enum values stay verbatim (they are the routing keys); the prose carries a
    // member-editable label and a provider account id, so it is sanitised.
    enum: labels,
    description: sanitiseTextField(
      `${CONNECTION_DESCRIPTION_PREFIX}${labels
        .map((label) => `${label} → ${routes.get(label)!.accountId ?? "no account id"}`)
        .join("; ")}`,
      CONNECTION_DESCRIPTION_MAX_BYTES,
    ),
  };
  const required = Array.isArray(schema.required) ? [...(schema.required as string[])] : [];
  required.push(CONNECTION_PARAM);
  return {
    ...descriptor,
    inputSchema: { ...schema, type: "object", properties, required } as Tool["inputSchema"],
  };
}

/** What a call that selects no route of `labels` is told. */
export function connectionSelectionMessage(
  toolName: string,
  received: unknown,
  labels: readonly string[],
): string {
  const suffix =
    received === undefined
      ? ""
      : ` Received ${JSON.stringify(received)}, which is not one of them.`;
  return `Tool "${toolName}" requires "${CONNECTION_PARAM}", one of: ${labels.join(", ")}.${suffix}`;
}
