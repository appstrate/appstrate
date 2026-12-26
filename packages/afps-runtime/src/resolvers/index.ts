// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * AFPS runtime resolvers.
 *
 * The integration `api_call` surface: credential-injecting HTTP call core,
 * `delivery.http` rendering, the outbound-HTTP engine, and the local /
 * remote integration resolvers.
 *
 * Skills are NOT resolved here. A skill package ships `SKILL.md` inside the
 * bundle and the runner materialises it on disk (`prepareBundleForPi` writes
 * `.pi/skills/{id}/SKILL.md`) — there is no resolution step, and the AFPS
 * spec defines none. The third-party extension seam for an alternative
 * runtime is {@link import("../conformance/adapter.ts").ConformanceAdapter},
 * not a resolver interface.
 *
 * NOTE: the `Tool` types here are the generic MCP Tool protocol from
 * `@afps-spec/types` — they describe the shape of a tool surfaced to the LLM
 * (e.g. the integration `api_call` tool built by `makeApiCallTool`). In AFPS
 * tools come from the MCP servers of integrations (§3.4, §7.1), NOT from loading a package
 * `entrypoint` module in-process.
 *
 * Specification: `afps-spec/spec.md` §8.
 */

// Spec-level contracts (Tool protocol, manifest refs) come straight from
// `@afps-spec/types`, the vendor-neutral projection of the AFPS spec.
export type { DependencyRef, JSONSchema, Tool, ToolContext, ToolResult } from "@afps-spec/types";

// Bundle surface passed to resolvers — the spec {@link Bundle} is the single
// contract. Each resolver looks up its dependencies via {@link resolvePackageRef}
// against {@link Bundle.packages}.
export type { Bundle, BundlePackage } from "../bundle/types.ts";

// RunEvent lives in src/types/ — re-exported here for convenience so
// resolver authors can import all the types they need from one place.
export type { RunEvent } from "@afps-spec/types";

export { resolvePackageRef } from "./bundle-adapter.ts";

// Canonical `delivery.http` credential-injection resolver (shared with
// `@appstrate/connect`, which re-exports these).
export {
  injectedQueryCredential,
  planHttpDeliveryInjection,
  resolveHttpDelivery,
  type HttpDeliveryConfig,
  type HttpDeliveryInjectionDecision,
  type HttpDeliveryPlan,
} from "./http-delivery.ts";

// Canonical `{{var}}` credential substitution — shared by the platform
// credential proxy (`@appstrate/connect` re-export) and the portable
// integration resolver.
export {
  substituteVars,
  templateHost,
  templateTarget,
  unresolvedPlaceholders,
} from "./template-vars.ts";

// `{{name}}` into a whole HTTP request, each value encoded for its place: `api_call` and the login paths.
export {
  RequestTemplateError,
  substituteRequest,
  UnencodableInputError,
} from "./request-template.ts";

// The caller half of an `api_call` (target, headers, body templates), one preparation for every path.
export type { PreparedApiCallRequest } from "./api-call-request.ts";

// The pre-send URL policy of every `api_call`.
export {
  beyondBoundReason,
  credentialStaysWithinBound,
  credentialUrlPolicy,
  credentialUnusableMessage,
} from "./credential-guard.ts";

export { decodeStrictBase64 } from "./strict-base64.ts";

// Reusable credential-injecting HTTP-call core — tool factory + helpers.
export {
  ABSOLUTE_BODY_CEILING,
  ABSOLUTE_MAX_RESPONSE_SIZE,
  MAX_REQUEST_BODY_SIZE,
  MAX_STREAMED_BODY_SIZE,
  STREAMING_THRESHOLD,
  errorExcerpt,
  makeApiCallTool,
  API_CALL_BODY_FROM_FILE_RULE,
  inlineApiCallRequestJsonSchema,
  inlineApiCallRequestSchema,
  invalidApiCallArguments,
  normalizeJsonBody,
  serializeInlineMultipart,
  workspaceApiCallRequestJsonSchema,
  workspaceApiCallRequestSchema,
  type InlineMultipartBody,
  resolveSafeFile,
  resolveSafePath,
  resolveWorkspaceFile,
  type ApiCallContext,
  type ApiCallFn,
  type ApiCallRequest,
  type ApiCallResponse,
  type ApiCallResponseBody,
  type ResolveBodyStreamOptions,
  type ResolvedRequestBody,
  type SerializeFetchResponseContext,
} from "./http-call-core.ts";

// The outbound half of every api_call path (platform proxy, local CLI):
// allowlist + SSRF gate per hop, pinned transport, credential rule across
// redirects, cookie capture, deadline.
export {
  API_CALL_TIMEOUT_MS,
  classifyApiCallFailure,
  fetchApiCall,
  HOP_BY_HOP_HEADERS,
  mayHaveReachedUpstream,
  redactCredentialHost,
  redactQueryCredential,
  relayableStatus,
  RESPONSE_COOKIE_HEADERS,
  type ApiCallFailureClass,
} from "./api-call-engine.ts";

// The one `api_call` sequence of every path, the credential source and the attempt injected.
export {
  runApiCall,
  type ApiCallAttempt,
  type ApiCallCredentialSet,
  type ApiCallExchange,
  type ApiCallOutcome,
  type ApiCallSequence,
} from "./api-call-sequence.ts";

// The failure codes every `api_call` path reports, and what maps onto them.
export type { ApiCallFailureCode } from "./api-call-failure-codes.ts";

// Sticky-cookie jar shared by both credential proxies and the redirect follower.
export { cookieScope, type CookieJar, type CookieScope } from "./cookie-jar.ts";

// Integration `api_call` surface — the portable equivalent of the platform's
// `{ns}__api_call` MCP tool. Reuses the same HTTP core (`makeApiCallTool`) as
// the runtime's spawned-integration resolvers.
export {
  LocalIntegrationResolver,
  RemoteAppstrateIntegrationResolver,
  readIntegrationRefs,
  readApiCallIntegrationMetas,
  readApiCallSurfaces,
  apiCallToolName,
  readIntegrationManifest,
  type IntegrationApiCallResolver,
  type IntegrationRef,
} from "./integration-api-call.ts";
