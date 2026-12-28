// SPDX-License-Identifier: Apache-2.0

// A line here is only what something OUTSIDE the package imports FROM THE
// BARREL, types as much as values: an options type its callers never name (they
// pass an object literal) stays exported from its own module only. knip enforces
// it: `includeEntryExports` is on for this workspace (`knip.config.ts`), so a
// barrel line with no reader fails the gate.
export {
  PiRunner,
  HOSTED_SESSION_AGENT_DIR,
  HOSTED_SESSION_CWD,
  derivePiCompactionSettings,
  prepareRequestedThinkingLevel,
  type PiRunnerOptions,
  type PiModelConfig,
} from "./pi-runner.ts";

// Same rule as the `pi-sdk.ts` block below: only what something OUTSIDE the
// package imports FROM THE BARREL (knip cannot tell — `index.ts` is an entry).
export { deriveProviderFromApi, PROVIDER_BY_API } from "./provider-map.ts";

// The llm-proxy's path convention, declared once. Read by `apps/api` to mount
// the proxy routes, and by the chat engine + the CLI to build the base URL a
// vendor client is pointed at.
export {
  LLM_PROXY_MOUNT,
  LLM_PROXY_ROUTES,
  RUN_LLM_PROXY_MOUNT,
  llmProxyClientTarget,
  llmProxyUrlPath,
  type ProxiedApiShape,
} from "./llm-proxy-routes.ts";
// `isProxiedApiShape` is read through the `./llm-proxy-routes` subpath, not
// the barrel.

// Warms `@earendil-works/pi-coding-agent` (dynamic import) so a host can
// overlap its ~200ms eval with other boot work instead of paying it on the
// first session's path. `Type` (pi-ai, cheap) is a
// static value export for building tool parameter schemas; the SDK type surface
// (Model/Api/Message/ExtensionFactory/ExtensionAPI) rides through here so
// consumers (e.g. the chat module's Pi engine) never import the vendor SDK
// directly — the single-import-surface guard is the barrel.
//
// This list is deliberately the *consumed* surface, not everything `pi-sdk.ts`
// holds. `streamSimple`/`SimpleStreamOptions`/`AssistantMessageEventStream`,
// `Transport`, `KnownApi`, `Context` and `ModelRuntime` stay in `pi-sdk.ts` for
// in-package use: no consumer imports them from this barrel. A line belongs
// here only when something outside the package imports it.
export {
  isContextOverflow,
  isRetryableAssistantError,
  unsafeSchema,
  loadPiCodingAgentSdk,
  type PiCodingAgentSdk,
} from "./pi-sdk.ts";
export type { Api, Model, Message, ExtensionAPI, ExtensionFactory } from "./pi-sdk.ts";
export type { PiSdkUsage } from "./pi-sdk.ts";

export { completeText, type CompleteTextInput } from "./one-shot.ts";

export { prepareBundleForPi } from "./bundle-extensions.ts";

export { INLINE_IMAGE_BUDGET_BYTES } from "./inline-image-budget.ts";

export { createPiSession } from "./pi-session.ts";

export {
  PLATFORM_MODEL_TRANSPORT,
  routeModelRequests,
  tokenRequestAuth,
} from "./model-requests.ts";

export { buildApiCallExtensionFactory } from "./api-call-bridge.ts";

export { pickOperatorSidecarEnv, SIDECAR_OPERATOR_ENV_KEYS } from "./sidecar-operator-env.ts";
// `SIDECAR_OPERATOR_ENV_KEYS` is read by the API boot warning on unread env keys
// (`apps/api/src/lib/unread-env-keys.ts`), which needs every key the platform consumes.

// The one Pi session subscriber, whatever the surface (a run here, a chat turn).
export {
  createTranscriptDriver,
  type ToolResponseRecord,
  type TranscriptDriver,
} from "./transcript/driver.ts";
// A transcript read back into a Pi session: the next turn of a conversation, or of a chain of runs.
export {
  buildTranscriptHistory,
  resolveSummaryCheckpoint,
  type HistoryModel,
  type SummaryCheckpoint,
  type TranscriptHistory,
  type TranscriptHistoryOptions,
  type TranscriptHost,
} from "./transcript/history.ts";
export { piSessionId, reconstructPiSession } from "./transcript/session.ts";
export { createEntryAnchors } from "./transcript/anchors.ts";
export {
  givenBackBudget,
  givenBackExtension,
  roomAfterSummary,
  startThatFits,
  type GivenBack,
} from "./transcript/given-back.ts";
export { createAbortRace, settledWithin } from "./transcript/timing.ts";
export { createModelRequestMeter } from "./transcript/usage.ts";

export { startSinkHeartbeat, type SinkHeartbeatHandle } from "./sink-heartbeat.ts";

export { mcpContentToPi, mcpToolForwardFactory } from "./mcp-forward.ts";

export { integrationOf } from "./tool-integration.ts";

export {
  toolSourceFactories,
  type RequiredSourceFailure,
  type ToolDefinitionVerdict,
  type ToolSource,
  type ToolSourceDefinition,
  type ToolSourceFinishContext,
  type ToolSourceHostOptions,
} from "./tool-source.ts";

export type { RuntimeEventEmitter } from "./runtime-event.ts";

export {
  localWorkspacePort,
  portFileReader,
  type WorkspaceEntry,
  type WorkspacePort,
} from "./workspace-port.ts";
export type { WorkspaceListing } from "./workspace-port.ts";

export {
  ARTIFACT_FAILURE_CODES,
  createPortFileUploader,
  inputFilePath,
  placeRunFiles,
  portOutputsSource,
  summarizeArtifacts,
  sweepOutputs,
  UploadError,
  type PublishedIdentities,
  type PublishFileBytes,
  type RunInputFile,
  type UploadFailureCode,
} from "./workspace-files.ts";

export {
  apiCallSurface,
  type ApiCallSurface,
  apiUploadCallThrough,
  saveApiCallResponse,
} from "./api-call-files.ts";

export { createConcurrencyGate, type ConcurrencySlot } from "./concurrency-gate.ts";

export type {
  ChildRunAlert,
  ChildRunEnd,
  ChildRunNews,
  ChildRunPort,
  OpenRun,
} from "./child-runs.ts";
export { untilAborted } from "./until-aborted.ts";
