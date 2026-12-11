// SPDX-License-Identifier: Apache-2.0

/**
 * Single import surface ("barrel") for the Pi Coding Agent SDK
 * (`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`).
 *
 * With `pi-model.ts`, the ONLY files in `@appstrate/runner-pi` allowed to import
 * the Pi SDK directly — enforced by the `no-restricted-imports` ESLint
 * guard (see `eslint.config.mjs`). Every other module imports the symbols
 * it needs from here, so swapping or forking the single-vendor SDK is a
 * two-file change.
 *
 * Re-exports preserve type identity (`export type { ... }`), so consumers
 * see the exact same nominal types as a direct SDK import would yield.
 *
 * Rationale + fork-contingency plan: `docs/architecture/SUPPLY_CHAIN.md`.
 */

// --- cheap value (pi-ai, ~40ms) ---
// `unsafeSchema` (pi-schema's `unsafe`, an identity function that only brands
// the type) is used synchronously at tool-registration time to wrap parameter
// JSON Schemas, so it stays a static export. `InMemoryCredentialStore` backs the
// in-memory credential store of an in-process loop (`model-binding.ts`).
export { InMemoryCredentialStore } from "@earendil-works/pi-ai";
// The chat tells a refused file from a context overflow or a transient failure with Pi's own
// verdicts.
export { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai";
export { unsafe as unsafeSchema } from "@earendil-works/pi-schema";
// One request, no session: what a side call such as the chat's title takes (`one-shot.ts`).
export { completeSimple } from "@earendil-works/pi-ai/compat";
// The stream a wrapper of the model runtime hands Pi (`model-requests.ts`).
export { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
// NOTHING TEST-ONLY BELONGS IN THIS FILE: the `no-restricted-imports` guard
// covers `src/**` only, so tests import the vendor entrypoints directly. Pi's
// registry (`pi-ai/providers/all`) stays in `pi-model.ts`: ~14 ms to import,
// sidecar bundle 1.55 → 2.15 MB.

// --- types (erased at runtime) ---
export type { ModelRuntime, ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
export type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  KnownApi,
  Model,
  Transport,
  Message,
} from "@earendil-works/pi-ai";
// The vendor's own event/usage shapes. Consumers keep their own narrow
// structural views (a mapper must stay testable with synthetic events, and the
// SDK value graph must stay behind `loadPiCodingAgentSdk()`); these exist so
// those views can be PINNED against the vendor at compile time. Type-only, so
// they are erased and drag nothing into the runtime graph.
export type { AgentSessionEvent as PiSdkAgentSessionEvent } from "@earendil-works/pi-coding-agent";
export type {
  AssistantMessageEvent as PiSdkAssistantMessageEvent,
  Usage as PiSdkUsage,
} from "@earendil-works/pi-ai";

// --- heavy value surface (pi-coding-agent, ~200ms) behind a dynamic import ---
// `@earendil-works/pi-coding-agent` is the single most expensive module to
// evaluate in the runtime graph. The specifier appears ONLY inside the
// `import()` call below so that `bun build --outfile` keeps it OUT of the
// bundle's eager top-level graph: a *static* `export … from "…pi-coding-agent"`
// is hoisted to an eager top-level import, and even a static import reached
// only through a dynamically-imported internal module is hoisted eager — so the
// laziness MUST land on this external specifier directly. Callers await
// `loadPiCodingAgentSdk()` at session-build time; the container entrypoint warms
// it during the network-bound provisioning phase so the eval overlaps that I/O.
export type PiCodingAgentSdk = typeof import("@earendil-works/pi-coding-agent");
export function loadPiCodingAgentSdk(): Promise<PiCodingAgentSdk> {
  return import("@earendil-works/pi-coding-agent");
}
