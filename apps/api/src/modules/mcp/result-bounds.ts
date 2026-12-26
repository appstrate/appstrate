// SPDX-License-Identifier: Apache-2.0

/**
 * How much of an integration tool's answer the MCP server hands back to its client
 * (`docs/architecture/INTEGRATIONS_RUNTIME.md`, "Through MCP").
 */

/**
 * Body bytes one result carries, across all its entries, counted as the bodies weigh JSON-escaped,
 * and so the most `max_response_bytes` may ask for one. A result travels twice (text and
 * `structuredContent`): 256 KiB of bodies keeps it under the ~1 MB practical MCP response limit.
 */
export const MAX_RESULT_BYTES = 256 * 1024;

/** The cap on one text body: the sidecar's inline budget (~8 000 tokens). */
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024;
