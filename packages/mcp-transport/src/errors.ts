// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The error a surface handler or provider throws: a JSON-RPC error with no SDK behind it. Each
 * protocol-era binding translates it to the error class of its own SDK, so the surface never
 * names one.
 */
export class McpSurfaceError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpSurfaceError";
  }
}

/** The JSON-RPC codes a surface raises. */
export const MCP_ERROR_CODE = {
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
  /** `resources/read` of an unknown URI (MCP 2025-11-25; the 2026-07-28 codec sends -32602). */
  ResourceNotFound: -32002,
} as const;
