// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * `@appstrate/runner-pi/large-result`: a tool result too large for the model's
 * context, kept aside and read in chunks. Imported by the sidecar's compiled
 * binary as well as the platform, so nothing here reaches the Pi SDK or pino.
 */

export { BlobStore, parseBlobUri } from "./blob-store.ts";
export {
  DEFAULT_INLINE_OUTPUT_TOKENS,
  DEFAULT_RUN_OUTPUT_BUDGET_TOKENS,
  TokenBudget,
  estimateTokens,
} from "./token-budget.ts";
export {
  budgetMcpToolResult,
  spillTextIfOverBudget,
  type ToolOutputBudgetDeps,
} from "./tool-output-spill.ts";
export { boundUpstreamError } from "./upstream-error.ts";
export { setLargeResultLogger } from "./log.ts";
export { boundedSourceRead } from "./bounded-read.ts";
export {
  API_CALLS_IN_FLIGHT_PER_RUN,
  largeBodyGate,
  largeBodyStats,
  runCallGate,
  withBufferedBody,
} from "./bounded-body.ts";
export { createLargeResultStore, type LargeResultOwner } from "./store.ts";
export {
  CHUNK_REQUEST_PROPERTIES,
  ChunkRequestError,
  DEFAULT_CHUNK_CHARS,
  MAX_SOURCE_BYTES,
  chunkSummary,
  isChunkRequested,
  parseChunkRequest,
  readChunk,
  type Chunk,
  type ChunkRequest,
} from "./reader.ts";
