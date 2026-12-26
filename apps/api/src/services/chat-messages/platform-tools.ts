// SPDX-License-Identifier: Apache-2.0

/**
 * Build the Pi extension factories that expose the platform's own MCP tools
 * to the session of a chat message — exactly the tools the platform MCP server
 * declares to the caller (`search` / `describe` / `invoke_operation`,
 * `start_run`, `call_integration_tool`, and whatever it adds later), so the assistant pilots
 * the platform with the caller's own permissions, through the one door every
 * MCP client uses.
 *
 * The chat discovers the server's tools via `listTools()` (or its cached surface) and hands them
 * to the wrapper every loop's tools go through (`toolSourceFactories`), as one tool source: one
 * forwarding Pi tool per advertised tool, its result finished by the chat (spaces, connect
 * offers, the turn's large results, images). `start_run` is launched by the chat itself, and
 * comes with the chat's own `continue_run` (`run-tools.ts`). The assistant's own tools (its memory,
 * the changes it proposes) are those of any run of it, called on their handlers. `read_resource`
 * reads a large result the turn kept by range or pattern, and any other resource of the platform
 * server (a skill's files, by `skill://` URI) through `resources/read`.
 */

import { withMessageToolCall } from "./launch-origin.ts";
import { connectPlatformMcp } from "./platform-connection.ts";
import { callRunTool } from "../run-loop/tool-sources/platform-source.ts";
import type { RunToolsRun } from "../run-tools-mcp.ts";
import { createCallPresentations, type CallPresentations } from "./call-presentation.ts";
import { isStartRunTerminalStatus, type InlineRunModel } from "@appstrate/core/start-run-client";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import {
  disclosedSpaces,
  OPERATION_SPACES_META_KEY,
  spaceIdRefusal,
} from "@appstrate/core/mcp-spaces";
import { PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { isLookupTool, TOOL_PRESENTATION_META_KEY } from "@appstrate/core/mcp-presentation";
import { parseSkillUri } from "@appstrate/core/skill-address";
import { SKILL_DEFINITION_META_KEY } from "@appstrate/core/skill-uri";
import {
  isRelayedResult,
  type AppstrateMcpClient,
  type AppstrateToolDefinition,
  type CallToolResult,
  type Tool,
} from "@appstrate/mcp-transport";
import {
  toolSourceFactories,
  untilAborted,
  type ExtensionFactory,
  type ToolSource,
  type ToolSourceFinishContext,
} from "@appstrate/runner-pi";
import {
  READ_RESOURCE_TOOL,
  readResourceToolFactory,
} from "@appstrate/runner-pi/read-resource-tool";
import { stripMcpToolPrefix } from "./tool-response.ts";
import { offerScopeOf, type OfferScope } from "@appstrate/core/connect-offer";
import {
  finishPlatformResult,
  mcpResultToPi,
  memoryChangeOf,
  readableResources,
  toPiToolResult,
  withTurnBudgetNote,
  withTurnBudgetNotes,
} from "@appstrate/runner-pi/platform-result";
import { logger } from "../../lib/logger.ts";
import { isFileUri } from "@appstrate/core/file-uri";
import type { FileDelivery } from "@appstrate/runner-pi/file-input";
import type { UserEntryBody } from "./user-entry.ts";
import type { TurnPdfInput } from "@appstrate/runner-pi/pdf-input";
import { platformMcpSurfaceCache, type PlatformMcpSurface } from "./mcp-surface-cache.ts";
import type { TurnLargeResults } from "./large-results.ts";
import { runToolExtensions, START_RUN_TOOL } from "./run-tools.ts";
import type { PiToolResult, PiTurnBudget } from "./tool-result.ts";
import { recordResultSpaces, type TurnSpaces } from "./turn-spaces.ts";
import { LINKED_SUMMARY_FIELD, linkedResultSummary } from "@appstrate/ui/transcript/tool-result";

const SEARCH_TOOL = "search";

interface PlatformMcpTools {
  extensionFactories: ExtensionFactory[];
  /** Server usage guidance (MCP `instructions`), to append to the system prompt. */
  instructions?: string;
  /** The tools whose calls only look things up (`isLookupTool`), by the name the model calls. */
  lookupTools: ReadonlySet<string>;
  /** How the platform announces each forwarded call is shown. */
  callPresentations: CallPresentations;
  surfaceCached: boolean;
  /** Idempotent teardown of the MCP client. */
  close(): Promise<void>;
}

type BuildPlatformMcpToolsOptions = {
  /** Platform MCP endpoint (`/api/mcp/o/:org?renders_cards=true`). */
  url: string;
  /** The spaces a call may name: each space-acting call takes its `space_id`. */
  organization: TurnSpaces;
  /** Auth + org headers (the message's bearer, which ends with it, + org id). */
  headers: Record<string, string>;
  /**
   * The parts of the message the turn answers, for `continue_run` to send its text; absent when
   * the turn answers none (the end of a run opened it).
   */
  userParts?: UserEntryBody["parts"];
  /** Cancellation for tool calls + the poll loop of the run tools. */
  signal: AbortSignal;
  /** Turn deadline + step counter — bounds the run tools and feeds the budget note. */
  turnBudget: PiTurnBudget;
  /** Transport of every platform hop made here (`platformFetch`). */
  fetch: typeof fetch;
  /** The assistant's own tools for this message, and the run they act for. */
  own?: { run: RunToolsRun; tools: readonly AppstrateToolDefinition[] };
  surfaceKey?: string;
  /**
   * The model the user chose for the turn's INLINE runs (the composer's opt-in): handed to the
   * launch client, which refuses a tool call that names another.
   */
  inlineRunModel?: InlineRunModel;
  /** `search` finds each skill by its draft, as the turn's catalogue lists it (`turnUsesDrafts`). */
  skillDrafts?: boolean;
  fileDelivery: FileDelivery;
  pdfInput?: TurnPdfInput;
  /**
   * Where a result too large for the model's context is kept for this turn, and what
   * `read_resource` reads those links from. Owned by the caller, which releases it.
   */
  largeResults: TurnLargeResults;
};

/**
 * Open the platform MCP client, discover its tools, and build one Pi extension
 * factory per tool. Caller owns the returned `close()` (call it in the turn's
 * finally). Throws if the MCP handshake or tool listing fails — the chat's whole
 * value is the meta-tools, so a failure here is a genuine misconfiguration, not
 * a silently-degraded no-tools chat. On a cache hit the client opens on the first
 * `tools/call`; a failed lazy connect fails that call and evicts the entry unless
 * the turn was stopped, so the next turn handshakes eagerly and fails loudly.
 */
export async function buildPlatformMcpTools(
  opts: BuildPlatformMcpToolsOptions,
): Promise<PlatformMcpTools> {
  // The turn's signal (not a tool call's — a lazy connect is shared) keeps stop and deadline live.
  const connect = () => connectPlatformMcp(opts, opts.signal);

  const { surfaceKey } = opts;
  const cached = surfaceKey === undefined ? undefined : platformMcpSurfaceCache.get(surfaceKey);
  let surface: PlatformMcpSurface;
  let client: Promise<AppstrateMcpClient> | undefined;
  if (cached) {
    surface = cached;
  } else {
    const opened = await connect();
    try {
      const listed = await opened.listTools({ signal: opts.signal });
      surface = { tools: listed.tools, instructions: opened.getInstructions() };
    } catch (err) {
      await opened.close().catch(() => {});
      throw err;
    }
    client = Promise.resolve(opened);
    if (surfaceKey !== undefined) platformMcpSurfaceCache.set(surfaceKey, surface);
  }

  let closed = false;
  const getClient = (): Promise<AppstrateMcpClient> => {
    if (closed) return Promise.reject(new Error("platform MCP client already closed"));
    client ??= connect().catch((err: unknown) => {
      client = undefined;
      if (surfaceKey !== undefined && !opts.signal.aborted) {
        platformMcpSurfaceCache.delete(surfaceKey);
      }
      throw err;
    });
    return client;
  };

  const runOrigin = new URL(opts.url).origin;
  const { organization } = opts;
  const forwarded = surface.tools.filter((tool) => tool.name !== START_RUN_TOOL);
  // One Pi tool per forwarded tool, in the order the source announces them.
  const callPresentations = createCallPresentations(
    new Set(forwarded.map((tool) => stripMcpToolPrefix(tool.name))),
  );
  const forwarders = platformToolFactories(forwarded, getClient, opts, callPresentations);
  // The server's order, the run tools in the place of its `start_run`. Whatever the conversation
  // holds: a list that changed between two turns would lose the provider's prompt cache.
  const extensionFactories = [
    ...surface.tools.flatMap((tool) =>
      tool.name === START_RUN_TOOL
        ? runToolExtensions(tool, {
            origin: runOrigin,
            headers: opts.headers,
            organization,
            userParts: opts.userParts ?? [],
            fetch: opts.fetch,
            signal: opts.signal,
            turnBudget: opts.turnBudget,
            ...(opts.inlineRunModel ? { inlineRunModel: opts.inlineRunModel } : {}),
          })
        : [forwarders.shift()!],
    ),
    ...ownToolFactories(opts),
    makeReadResourceExtension(getClient, opts),
  ];

  const close = async () => {
    if (closed) return;
    closed = true;
    // A connect still in flight is waited out, then closed: nothing else would.
    const open = await client?.catch(() => undefined);
    await open
      ?.close()
      .catch((err) => logger.warn("chat pi mcp close failed", { err: String(err) }));
  };

  return {
    extensionFactories,
    ...(surface.instructions ? { instructions: surface.instructions } : {}),
    // `read_resource` is the chat's own, and only reads.
    lookupTools: new Set([
      ...surface.tools
        .filter((tool) => isLookupTool(tool))
        .map((tool) => stripMcpToolPrefix(tool.name)),
      READ_RESOURCE_TOOL,
    ]),
    callPresentations,
    surfaceCached: cached !== undefined,
    close,
  };
}

/**
 * Refuse a space a call names outside the turn's, or record it before the call is dispatched
 * there: the space is never defaulted.
 */
async function enterNamedSpace(
  organization: TurnSpaces,
  spaceId: unknown,
): Promise<Record<string, unknown> | undefined> {
  const refusal = spaceIdRefusal(organization.spaces, spaceId);
  if (refusal) return { ...refusal };
  await organization.touch(spaceId as string);
  return undefined;
}

/**
 * A refusal rendered as a tool result, as the platform renders its own (`refusalResult`): failed,
 * presented as the call `received` was.
 */
function refusalToolResult(
  refusal: Record<string, unknown>,
  received: CallToolResult,
  scope: OfferScope,
  turnBudget: PiTurnBudget,
) {
  return withTurnBudgetNote(
    mcpResultToPi(
      {
        content: [{ type: "text", text: JSON.stringify(refusal, null, 2) }],
        isError: true,
        _meta: { [TOOL_PRESENTATION_META_KEY]: received._meta?.[TOOL_PRESENTATION_META_KEY] },
      },
      scope,
    ),
    turnBudget,
  );
}

/**
 * The platform's meta-tools of one turn as one tool source, served by the platform MCP client
 * under their unprefixed names. What the turn announces is what its server serves: the cached
 * surface, or the one listed for this turn, so readiness waits on nothing and judges no drift.
 *
 * `received` hands back each call's result as the server sent it, once, by the call's arguments
 * object (the one the wrapper hands back to `finishResult`). The wrapper finishes the result
 * projected for the model (`assistantVisibleMcpResult`), which drops a structured payload beside an
 * audience-private block; what the turn records of a result (the spaces it read) is read from what
 * the server sent.
 */
function platformToolSource(
  tools: readonly Tool[],
  getClient: () => Promise<AppstrateMcpClient>,
  turnSignal: AbortSignal,
  runId: string,
  callPresentations: CallPresentations,
  skillDrafts: boolean,
): { source: ToolSource; received: (args: object) => CallToolResult | undefined } {
  const upstream = new Map(tools.map((tool) => [stripMcpToolPrefix(tool.name), tool]));
  const announced = [...upstream].map(([name, tool]) => ({
    descriptor: { ...tool, name, description: tool.description ?? name },
    fingerprint: JSON.stringify(tool),
  }));
  const receivedByCall = new WeakMap<object, CallToolResult>();
  return {
    source: {
      integrationId: PLATFORM_INTEGRATION_ID,
      required: false,
      announced,
      ready: Promise.resolve(announced),
      async call(name, args, signal, toolCallId) {
        const callSignal = signal ?? turnSignal;
        const client = await untilAborted(getClient(), callSignal);
        // A run the call launches records it as its origin.
        const result = await withMessageToolCall(runId, toolCallId, () =>
          client.callTool(
            { name: upstream.get(name)!.name, arguments: args },
            {
              signal: callSignal,
              ...(skillDrafts && name === SEARCH_TOOL
                ? { meta: { [SKILL_DEFINITION_META_KEY]: "draft" } }
                : {}),
              // Asking for progress is what has the platform announce the call's presentation.
              ...(toolCallId !== undefined
                ? { onProgress: (progress) => callPresentations.heard(toolCallId, progress) }
                : {}),
            },
          ),
        );
        receivedByCall.set(args, result);
        return result;
      },
    },
    received: (args) => {
      const result = receivedByCall.get(args);
      receivedByCall.delete(args);
      return result;
    },
  };
}

/**
 * The Pi tools of the platform's forwarded meta-tools, one per tool in `tools`' order, through
 * the wrapper every loop's tools go through.
 */
function platformToolFactories(
  tools: readonly Tool[],
  getClient: () => Promise<AppstrateMcpClient>,
  opts: BuildPlatformMcpToolsOptions,
  callPresentations: CallPresentations,
): ExtensionFactory[] {
  const { source, received } = platformToolSource(
    tools,
    getClient,
    opts.signal,
    opts.turnBudget.runId,
    callPresentations,
    opts.skillDrafts === true,
  );
  const schemas = new Map(source.announced.map((d) => [d.descriptor.name, d.descriptor]));
  const { factories } = toolSourceFactories<PiToolResult>([source], {
    // Never asked: the announced definitions are the served ones. Closed all the same.
    verdict: async () => "pending",
    finishResult: (visible, ctx) =>
      finishChatResult(
        { visible, received: received(ctx.args) ?? visible },
        ctx,
        schemas.get(ctx.toolName)?.inputSchema,
        opts,
      ),
    // Never called: the source is not required, and its readiness cannot fail.
    onRequiredFailure: () => {},
    log: logger,
  });
  // The server's order is kept by position: one tool per announced definition, in order.
  if (factories.length !== tools.length) {
    throw new Error(`platform tools: ${factories.length} Pi tools for ${tools.length} definitions`);
  }
  return factories;
}

/** The Pi tools of the assistant itself, called for the message's run on the handlers every run has. */
function ownToolFactories(opts: BuildPlatformMcpToolsOptions): ExtensionFactory[] {
  const { own } = opts;
  if (!own || own.tools.length === 0) return [];
  const tools = new Map(own.tools.map((tool) => [tool.descriptor.name, tool]));
  const announced = own.tools.map(({ descriptor }) => ({
    descriptor: { ...descriptor, description: descriptor.description ?? descriptor.name },
    fingerprint: descriptor.name,
  }));
  const source: ToolSource = {
    integrationId: PLATFORM_INTEGRATION_ID,
    required: false,
    announced,
    ready: Promise.resolve(announced),
    call: (name, args, signal, toolCallId) =>
      callRunTool(own.run, tools.get(name)!, args, {
        signal: signal ?? opts.signal,
        ...(toolCallId ? { toolCallId } : {}),
      }),
  };
  return toolSourceFactories<PiToolResult>([source], {
    verdict: async () => "pending",
    finishResult: async (result, call) => ({
      ...(await finishPlatformResult(result, call, resultOptions(opts))),
      ...memoryChangeOf(result),
    }),
    onRequiredFailure: () => {},
    log: logger,
  }).factories;
}

/** How a platform result reaches this message's model and screen. */
const resultOptions = (opts: BuildPlatformMcpToolsOptions) => ({
  link: opts.largeResults.link,
  images: opts.fileDelivery.image,
  ...(opts.pdfInput ? { pdfInput: opts.pdfInput } : {}),
  budget: opts.turnBudget,
  screen: CHAT_SCREEN,
});

/**
 * Finish a platform tool result for the model: the spaces it names or read are checked and recorded
 * first (a refusal withholds it), then the platform's own finisher shapes it, with the connect
 * cards and the linked outcomes the chat's screen shows. The spaces are read from `received`, the
 * result as the server sent it.
 */
async function finishChatResult(
  { visible, received }: { visible: CallToolResult; received: CallToolResult },
  call: ToolSourceFinishContext,
  inputSchema: unknown,
  opts: BuildPlatformMcpToolsOptions,
): Promise<PiToolResult> {
  const { toolName, args } = call;
  const { turnBudget, organization } = opts;
  const scope = offerScopeOf(toolName, { arguments: args, relayed: isRelayedResult(received) });
  // The platform records each operation's resolved execution space before dispatch,
  // through the signed bearer's beforeMcpSpaceAct callback. Other disclosed spaces (a
  // search, or the alternatives on a refusal) can only be known from the result.
  const serverSpaces = received._meta?.[OPERATION_SPACES_META_KEY];
  const actedSpaceIds =
    Array.isArray(serverSpaces) &&
    serverSpaces.every(
      (id): id is string =>
        typeof id === "string" && organization.spaces.some((space) => space.id === id),
    )
      ? serverSpaces
      : undefined;
  if (serverSpaces !== undefined && !actedSpaceIds) {
    return refusalToolResult(
      {
        code: "spaces_not_recorded",
        error: "The operation returned a space outside this conversation.",
      },
      received,
      scope,
      turnBudget,
    );
  }
  const unrecorded = await recordResultSpaces(
    organization,
    disclosedSpaces({ name: toolName, inputSchema }, args, received),
  );
  if (unrecorded) return refusalToolResult(unrecorded, received, scope, turnBudget);
  const finished = await finishPlatformResult(visible, call, resultOptions(opts));
  const endedRunId = toolName === "invoke_operation" ? endedRunOf(received) : undefined;
  return {
    ...finished,
    ...(actedSpaceIds && { actedSpaceIds }),
    ...(endedRunId && { endedRunId }),
  };
}

/** What the chat's screen reads of the outcome of a text kept behind a link. */
const CHAT_SCREEN = {
  linkedSummary: (payload: unknown) => {
    const summary = linkedResultSummary(payload);
    return summary && { [LINKED_SUMMARY_FIELD]: summary };
  },
};

/**
 * The head of a run as the API serves it, up to its status: no nested value comes before it. Read
 * where the MCP server cut the body, which is then no JSON.
 */
const RUN_HEAD = /^\{"id":"(?<id>[^"]+)"[^{}]*?"status":"(?<status>[^"]+)"/;

/** The run an operation answered itself, ended (`getRun` read it, `cancelRun` did it). */
function endedRunOf(received: CallToolResult): string | undefined {
  const body = asRecordOrNull(received.structuredContent)?.body;
  const run = typeof body === "string" ? RUN_HEAD.exec(body)?.groups : asRecordOrNull(body);
  return typeof run?.id === "string" && isStartRunTerminalStatus(run.status) ? run.id : undefined;
}

/**
 * `read_resource` Pi tool. A large tool result this turn kept (`appstrate://tool-output/…`) is
 * read by range or by pattern from the turn's own store, the only owner its resolver names.
 * Anything else is `resources/read` on the platform MCP server, the only server it reaches —
 * how the model reads a skill's `SKILL.md` or one of its files by its `skill://` URI — read
 * whole. The same live projection serves embedded resources from `read` and governed connector
 * reads. Every result, a chunk of a kept result included, ends with the turn-budget note.
 */
function makeReadResourceExtension(
  getClient: () => Promise<AppstrateMcpClient>,
  opts: BuildPlatformMcpToolsOptions,
): ExtensionFactory {
  const { signal, turnBudget, organization, largeResults } = opts;
  const readResource = readResourceToolFactory({
    description:
      "Read a resource of the Appstrate platform by its URI, such as a skill's SKILL.md or one of its files (`skill://…`). Returns bounded text, images or PDFs for the current model. Other formats return a description. A tool result too large to show inline (`appstrate://tool-output/…`) is read by range (`offset`, `limit`) or by literal `pattern`, during the turn that produced it.",
    uriDescription:
      "The resource URI. A skill's file sits next to its SKILL.md: replace `SKILL.md` in the skill's URI with the file's path.",
    resolve: async (uri) => largeResults.resolve(uri),
    toolBudget: largeResults.tokenBudget,
    async render(uri, toolCallId, execSignal) {
      const callSignal = execSignal ?? signal;
      const skillSpace = parseSkillUri(uri)?.spaceId;
      if (skillSpace) {
        const refusal = await enterNamedSpace(organization, skillSpace);
        if (refusal) {
          return toPiToolResult(refusal, offerScopeOf(READ_RESOURCE_TOOL, { arguments: { uri } }));
        }
      }
      // The file's space is read before the read: a file deleted in between would otherwise be
      // served with its space unrecorded. The platform reads it in its own space when the
      // bearer may enter it and refuses any other as missing, so only a read it served records
      // that space, before its content leaves; a refused one records, and reveals, nothing.
      const fileSpace = isFileUri(uri) ? await organization.fileSpace(uri) : undefined;
      const client = await untilAborted(getClient(), callSignal);
      const result = await client.readResource({ uri }, { signal: callSignal });
      if (fileSpace && organization.spaces.some((space) => space.id === fileSpace)) {
        await organization.touch(fileSpace);
      }
      return {
        ...readableResources(
          result.contents,
          { images: opts.fileDelivery.image, pdfInput: opts.pdfInput },
          toolCallId,
        ),
        details: { uri },
      };
    },
  });
  return withTurnBudgetNotes(readResource, turnBudget);
}
