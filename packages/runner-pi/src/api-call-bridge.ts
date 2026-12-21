// SPDX-License-Identifier: Apache-2.0

/**
 * Build the LLM-facing `{ns}__api_call` Pi tools for callers that resolve
 * integrations via an AFPS {@link IntegrationApiCallResolver} (today: the
 * `appstrate` CLI). Each apiCall integration becomes ONE Pi tool named
 * `{namespace}__api_call` — the name a run the platform executes gives it,
 * so the LLM-facing surface is identical wherever the run executes.
 *
 * The unified `api_call` surface exposes one tool per integration — the
 * integration is implied by the tool name, not a parameter.
 */
import { unsafeSchema, type ExtensionAPI, type ExtensionFactory } from "./pi-sdk.ts";
import type { Bundle } from "@appstrate/afps-runtime/bundle";
import { ApiCallFailureError } from "@appstrate/afps-runtime/errors";
import { apiCallStatusLine } from "@appstrate/mcp-transport";
import type { RuntimeEventEmitter } from "./runtime-event.ts";
import { piToolResultOrThrow } from "./pi-tool-result.ts";
import { registerIntegrationTool } from "./tool-integration.ts";
import {
  apiCallRequestJsonSchema,
  apiCallTargetJsonSchema,
  readIntegrationRefs,
  readApiCallIntegrationMetas,
  readApiCallSurfaces,
  apiCallToolName,
  readIntegrationManifest,
  type IntegrationApiCallResolver,
  type IntegrationRef,
  type Tool as AfpsTool,
  type ToolContext as AfpsToolContext,
} from "@appstrate/afps-runtime/resolvers";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import {
  resolveEffectiveToolSelection,
  selectedApiCallConfigs,
  type IntegrationManifest,
} from "@appstrate/core/integration";
import type { ToolPresentation } from "@appstrate/core/mcp-presentation";

// Pull body + responseMode JSON schemas from the canonical AFPS source so
// the LLM-facing schema documents the discriminated body union.
const SCHEMA_PROPERTIES =
  (apiCallRequestJsonSchema as { properties?: Record<string, unknown> }).properties ?? {};
const BODY_SCHEMA = SCHEMA_PROPERTIES.body ?? {};
const RESPONSE_MODE_SCHEMA = SCHEMA_PROPERTIES.responseMode ?? {};

export interface BuildApiCallExtensionFactoryOptions {
  bundle: Bundle;
  integrationResolver: IntegrationApiCallResolver;
  runId: string;
  workspace: string;
  emitEvent: RuntimeEventEmitter;
}

export interface ApiCallExtensions {
  factories: ExtensionFactory[];
  /** Integrations at least one factory was built for: the ones the agent can call. */
  integrationIds: ReadonlySet<string>;
  /** The `{ns}__api_call…` names the factories register, taken for any other tool of the run. */
  toolNames: ReadonlySet<string>;
}

const NO_EXTENSIONS: ApiCallExtensions = {
  factories: [],
  integrationIds: new Set(),
  toolNames: new Set(),
};

/**
 * Resolve every apiCall integration declared in the bundle's manifest and
 * expose each api_call tool the agent SELECTED as a `{ns}__api_call` Pi tool.
 * Returns no factories when the bundle declares none — safe to splice
 * unconditionally into the factory list.
 */
export async function buildApiCallExtensionFactory(
  opts: BuildApiCallExtensionFactoryOptions,
): Promise<ApiCallExtensions> {
  const refs = readIntegrationRefs(opts.bundle);
  if (refs.length === 0) return NO_EXTENSIONS;
  const root = opts.bundle.packages.get(opts.bundle.root)?.manifest;
  const agentTools = new Map(
    parseManifestIntegrations((root ?? {}) as Record<string, unknown>).map((e) => [e.id, e.tools]),
  );

  // Keep only refs with ≥1 SELECTED apiCall surface. Pure MCP-server
  // integrations have no generic call surface and are skipped (their tools
  // flow through the sidecar/runner path on the platform, not the CLI). An
  // integration may opt several auths into api_call, yielding multiple tools.
  const refsWithApiCall: IntegrationRef[] = [];
  const selectedByIntegration = new Map<string, ReadonlySet<string>>();
  for (const ref of refs) {
    const metas = readApiCallIntegrationMetas(opts.bundle, ref);
    const selected = selectedApiCallToolNames(
      readIntegrationManifest(opts.bundle, ref),
      agentTools.get(ref.name),
    );
    if (!metas.some((m) => selected.has(m.toolName))) continue;
    refsWithApiCall.push(ref);
    selectedByIntegration.set(ref.name, selected);
  }
  if (refsWithApiCall.length === 0) return NO_EXTENSIONS;

  const tools = await opts.integrationResolver.resolve(refsWithApiCall, opts.bundle);
  if (tools.length === 0) return NO_EXTENSIONS;

  // Each resolved tool is paired with its surface by name, never by position.
  const surfaces = new Map(
    readApiCallSurfaces(opts.bundle, refsWithApiCall).map((meta) => [apiCallToolName(meta), meta]),
  );
  const factories: ExtensionFactory[] = [];
  const integrationIds = new Set<string>();
  const toolNames = new Set<string>();
  for (const tool of tools) {
    const surface = surfaces.get(tool.name);
    if (!surface) {
      throw new Error(
        `api_call: the integration resolver returned ${JSON.stringify(tool.name)}, which no integration of the run declares`,
      );
    }
    if (!selectedByIntegration.get(surface.name)!.has(surface.toolName)) continue;
    factories.push(makeApiCallExtension(tool, surface.name, surface.toolName, opts));
    integrationIds.add(surface.name);
    toolNames.add(tool.name);
  }
  return { factories, integrationIds, toolNames };
}

/**
 * The api_call tools the platform grants this integration: those its EFFECTIVE selection (the
 * agent's `tools`, else the integration's `default_tools`) grants, by the rule the spawn
 * resolver applies. Anything else would expose a tool whose integration the run's connection
 * snapshot skipped as inert, which the proxy refuses.
 */
function selectedApiCallToolNames(
  manifest: unknown,
  agentTools: readonly string[] | "*" | undefined,
): ReadonlySet<string> {
  if (!manifest || typeof manifest !== "object") return new Set();
  const integration = manifest as IntegrationManifest;
  const selection = resolveEffectiveToolSelection(agentTools, integration);
  return new Set(selectedApiCallConfigs(integration, selection).map((cfg) => cfg.toolName));
}

/** `upstreamName`: the tool's name within its integration (`api_call…`). */
function makeApiCallExtension(
  tool: AfpsTool,
  integrationId: string,
  upstreamName: string,
  opts: BuildApiCallExtensionFactoryOptions,
): ExtensionFactory {
  const integration = { id: integrationId, tool: upstreamName };
  const present = (args: Record<string, unknown>): ToolPresentation => ({
    call: "proxied_request",
    method: typeof args.method === "string" && args.method ? args.method.toUpperCase() : "GET",
    subject: { kind: "integration", id: integrationId },
  });
  return (pi: ExtensionAPI) => {
    registerIntegrationTool(
      pi,
      integration,
      {
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: unsafeSchema<Record<string, unknown>>({
          type: "object",
          additionalProperties: false,
          required: ["target"],
          properties: {
            target: apiCallTargetJsonSchema,
            // The resolver's own, which an agent's limit narrows.
            method: (tool.parameters as { properties?: Record<string, unknown> }).properties
              ?.method ?? {
              type: "string",
              enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"],
            },
            headers: { type: "object", additionalProperties: { type: "string" } },
            body: BODY_SCHEMA,
            responseMode: RESPONSE_MODE_SCHEMA,
            substituteBody: { type: "boolean" },
          },
        }),
        async execute(toolCallId, params, signal) {
          const args = (params ?? {}) as Record<string, unknown>;
          const startedAt = Date.now();
          opts.emitEvent({
            type: "api_call.called",
            runId: opts.runId,
            integrationId,
            toolCallId,
            timestamp: startedAt,
          });
          const ctx: AfpsToolContext = {
            runId: opts.runId,
            toolCallId,
            workspace: opts.workspace,
            signal: signal ?? new AbortController().signal,
            emit(event) {
              opts.emitEvent(event as { type: string; [k: string]: unknown });
            },
          };
          let result: Awaited<ReturnType<AfpsTool["execute"]>>;
          try {
            result = await tool.execute(args, ctx);
            opts.emitEvent({
              type: "api_call.completed",
              runId: opts.runId,
              integrationId,
              toolCallId,
              durationMs: Date.now() - startedAt,
              isError: result.isError === true,
              timestamp: Date.now(),
            });
          } catch (err) {
            const code = err instanceof ApiCallFailureError ? err.code : undefined;
            opts.emitEvent({
              type: "api_call.failed",
              runId: opts.runId,
              integrationId,
              toolCallId,
              durationMs: Date.now() - startedAt,
              error: err instanceof Error ? err.message : String(err),
              ...(code ? { code } : {}),
              timestamp: Date.now(),
            });
            // Pi hands the model a thrown error's message: the sidecar's status line, then the
            // message, joined as `piToolResultOrThrow` joins the sidecar's text blocks.
            if (code) {
              throw new Error(`${apiCallStatusLine(0, code)}\n${(err as Error).message}`, {
                cause: err,
              });
            }
            throw err;
          }
          // Outside the try: a tool-level `isError` result throws here (Pi's
          // failure signal) and is not an `api_call.failed` execution error.
          // Pi's AgentToolResult only supports text + image content; AFPS
          // resource entries are coerced into a text stub.
          return piToolResultOrThrow({
            content: result.content.map((c) =>
              c.type === "text" || c.type === "image"
                ? c
                : ({ type: "text", text: `[resource ${c.uri}]` } as const),
            ),
            isError: result.isError === true,
          });
        },
      },
      present,
    );
  };
}
