// SPDX-License-Identifier: Apache-2.0

/**
 * The run MCP server — the tools of the `@appstrate/platform` system
 * integration, served over stateless Streamable HTTP on both MCP eras for ONE running run.
 *
 * Mounted at `POST /api/runs/{id}/mcp` for the host executing a remote run,
 * authenticated by the run's sink signature like the run's other callback
 * routes (the route owns the auth, this module nothing but the run it is
 * handed). A loop the platform hosts calls the same tools in process
 * (`services/run-loop/tool-sources/platform-source.ts`, over {@link buildRunTools}).
 *
 * Every tool writes through the state services directly, at call time: a
 * `note`, `pin` or `notify` is durable the moment the call returns, whether or
 * not the run reaches finalize.
 */

import type { Context } from "hono";
import { z } from "zod";
import {
  parseMcpPost,
  serveDualEraPost,
  type AppstrateToolDefinition,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { recallMemoryOutputSchema, runHistoryOutputSchema } from "@appstrate/core/mcp-result";
import { listResponse } from "@appstrate/core/list-query";
import {
  isRuntimeBoundIntegration,
  type IntegrationToolCatalogEntry,
} from "@appstrate/core/integration";
import { ApiError } from "../lib/errors.ts";
import { logger } from "../lib/logger.ts";
import { actorFromIds } from "../lib/actor.ts";
import {
  getRecentRuns,
  RUN_HISTORY_FIELDS,
  RUN_HISTORY_LIMIT_DEFAULT,
  RUN_HISTORY_LIMIT_MAX,
  RUN_TREE_MAX_LIVING_DESCENDANTS,
  setRunCheckpoint,
} from "./state/runs.ts";
import { appendTranscriptEntry } from "./state/transcript.ts";
import { transcriptStep } from "@appstrate/afps-runtime/events";
import {
  addMemory,
  CHECKPOINT_KEY,
  MAX_MEMORY_CONTENT,
  MAX_PINNED_KEY_LENGTH,
  MAX_PINNED_PER_SCOPE,
  PINNED_KEY_PATTERN,
  RECALL_LIMIT_DEFAULT,
  RECALL_LIMIT_MAX,
  recallMemories,
  scopeFromActor,
  upsertPinned,
  type PersistenceScope,
} from "./state/package-persistence.ts";
import { createAgentMessageNotifications } from "./state/notifications.ts";
import { resolveRunRecipients } from "./state/run-reads.ts";
import { isPlainObject } from "@appstrate/core/safe-json";
import { getErrorMessage } from "@appstrate/core/errors";
import type { RunSinkContext } from "../types/run-sink.ts";
import { INLINE_MANIFEST_RULE } from "@appstrate/core/start-run-client";
import { cancelDescendantRun, startChildRun } from "./run-tree-tools.ts";

/** Server identity returned by `initialize`. */
const RUN_TOOLS_SERVER_INFO = { name: "appstrate-platform", version: "1.0.0" } as const;

/** The running run the tools act for, resolved and authorised by the mount. */
export type RunToolsRun = Pick<
  RunSinkContext,
  "id" | "orgId" | "spaceId" | "packageId" | "userId" | "endUserId"
>;

interface ToolContext {
  run: RunToolsRun;
  /** The run actor's bucket, the default persistence scope. */
  actorScope: PersistenceScope;
  scopeFor: (scope: "actor" | "shared" | undefined) => PersistenceScope;
}

/** One call of a tool: its cancellation, and its id in the calling loop's transcript. */
interface ToolCall {
  signal: AbortSignal;
  toolCallId: string | undefined;
}

/**
 * The `_meta` key a loop the platform hosts carries a call's tool-call id under
 * (`run-loop/tool-sources/platform-source.ts`).
 */
export const TOOL_CALL_ID_META = "dev.appstrate/tool_call_id";

interface RunTool {
  descriptor: AppstrateToolDefinition["descriptor"];
  /** Served only to a run the platform hosts, never over the run's MCP endpoint. */
  hostedOnly: boolean;
  bind: (ctx: ToolContext) => AppstrateToolDefinition;
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

function structuredResult(payload: Record<string, unknown>): CallToolResult {
  return { ...textResult(JSON.stringify(payload)), structuredContent: payload };
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * One tool: its descriptor (the `inputSchema` derived from `args`, without the
 * `$schema` key) and a handler that parses the arguments, then runs `run`.
 * Invalid arguments and an `ApiError` 400 are tool errors the model can
 * correct; anything else thrown (a database failure, a foreign-key violation
 * when the agent was deleted mid-run) is logged and reaches the model as a
 * generic error, never with the driver's message.
 */
function defineTool<S extends z.ZodObject>(spec: {
  name: string;
  /** The display name a person reads (MCP `title`); the run journal names the call by it. */
  title: string;
  description: string;
  args: S;
  output?: z.ZodObject;
  hostedOnly?: true;
  run: (args: z.output<S>, ctx: ToolContext, call: ToolCall) => Promise<CallToolResult>;
}): RunTool {
  const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(spec.args);
  const descriptor = {
    name: spec.name,
    title: spec.title,
    ...(spec.output
      ? {
          outputSchema: z.toJSONSchema(
            spec.output,
          ) as AppstrateToolDefinition["descriptor"]["outputSchema"],
        }
      : {}),
    description: spec.description,
    inputSchema: inputSchema as AppstrateToolDefinition["descriptor"]["inputSchema"],
  };
  const bind: RunTool["bind"] = (ctx) => ({
    descriptor,
    handler: async (raw, extra) => {
      const parsed = spec.args.safeParse(raw ?? {});
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "(arguments)"}: ${issue.message}`)
          .join("; ");
        return errorResult(`${spec.name}: invalid arguments — ${detail}`);
      }
      try {
        const toolCallId = extra._meta?.[TOOL_CALL_ID_META];
        return await spec.run(parsed.data, ctx, {
          signal: extra.signal,
          toolCallId: typeof toolCallId === "string" ? toolCallId : undefined,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 400) {
          return errorResult(`${spec.name}: ${err.message}`);
        }
        logger.error("run MCP tool failed", {
          runId: ctx.run.id,
          tool: spec.name,
          error: getErrorMessage(err),
        });
        return errorResult(`${spec.name}: the platform could not complete this call`);
      }
    },
  });
  return { descriptor, hostedOnly: spec.hostedOnly === true, bind };
}

const scopeArg = (description: string) =>
  z.enum(["actor", "shared"]).optional().describe(description);

/** Bound of a `log` message, in characters; a longer one is refused. */
const LOG_MESSAGE_MAX = 2000;

/** Bounds of a `notify` message: one bell row, a title line and a short body. */
const NOTIFY_TITLE_MAX = 100;
const NOTIFY_MESSAGE_MAX = 500;

/**
 * The run tools, built on first use: their specs read bindings of `state/runs.ts` and its
 * neighbours, which an import cycle through the run launcher may not have initialised yet when
 * this module loads.
 */
const runTools = (): RunTool[] => (builtRunTools ??= defineRunTools());
let builtRunTools: RunTool[] | undefined;

const defineRunTools = (): RunTool[] => [
  defineTool({
    name: "log",
    title: "Log progress",
    description:
      "Send a progress message to the user. Write naturally — the user reads these in real time.",
    args: z.object({
      level: z
        .enum(["info", "warn", "error"])
        .describe("info: progress and milestones, warn: non-blocking issues, error: failures"),
      message: z
        .string()
        .max(LOG_MESSAGE_MAX)
        .describe(`Message for the user (max ${LOG_MESSAGE_MAX} characters)`),
    }),
    run: async ({ level, message }, { run }) => {
      await appendTranscriptEntry(
        { orgId: run.orgId },
        { runId: run.id },
        transcriptStep("log", level, { message }),
      );
      return textResult(`Logged [${level}]: ${message}`);
    },
  }),
  defineTool({
    name: "note",
    title: "Save a memory",
    description:
      "Append a long-term archive memory — a discovery, fact, or user preference worth keeping across future runs. " +
      "Archive memories are NOT injected into the system prompt; retrieve them on demand with this integration's `recall_memory` tool. " +
      'Scope defaults to "actor" — personal observations stay private to the calling actor (scheduled runs, ' +
      "manual triggers, and different members each see only their own notes). " +
      'Pass scope="shared" for facts universal to the space — API quirks, org conventions, shared-resource structure — ' +
      "so every actor can recall them. " +
      "Use for insights worth remembering (e.g. 'Gmail API paginates at 100 results', 'User prefers CSV format').",
    args: z.object({
      content: z
        .string()
        .min(1)
        .max(MAX_MEMORY_CONTENT)
        .describe(`Memory text to save (max ${MAX_MEMORY_CONTENT} characters)`),
      scope: scopeArg(
        'Persistence scope. "actor" (default) keeps the note private to the calling actor — well-suited for personal preferences. "shared" makes the note visible to every actor of the space; use for facts universal regardless of who triggered the run.',
      ),
    }),
    run: async ({ content, scope }, { run, scopeFor }) => {
      const saved = await addMemory(
        run.packageId,
        run.spaceId,
        run.orgId,
        scopeFor(scope),
        content,
        run.id,
      );
      if (!saved) {
        return errorResult(
          "note: the archive memory limit for this scope is reached; the note was not saved.",
        );
      }
      return textResult("Note saved");
    },
  }),
  defineTool({
    name: "pin",
    title: "Pin a slot",
    description:
      "Upsert a named slot pinned into the system prompt on every run. Last-write-wins per (scope, key). " +
      'Use key="checkpoint" for the carry-over checkpoint; other keys (e.g. "persona", "goals") create additional pinned blocks, ' +
      `a scope that holds ${MAX_PINNED_PER_SCOPE} keys (checkpoint excluded) refuses a new key and evicts nothing: reuse a stable key rather than deriving one from a date or an id. ` +
      'Scope defaults to "actor" — scheduled runs, manual triggers, and different members each get their own copy. ' +
      'Pass scope="shared" when the slot tracks a resource shared across actors (synced repo, shared inbox, shared DB), ' +
      "otherwise the agent will desynchronise across triggers.",
    args: z.object({
      key: z
        .string()
        .min(1)
        .max(MAX_PINNED_KEY_LENGTH)
        .regex(PINNED_KEY_PATTERN)
        .describe(
          'Pinned slot identifier. Lowercase, digits and underscores only. "checkpoint" is the carry-over slot.',
        ),
      content: z.unknown().describe("Arbitrary JSON value stored under the pinned slot."),
      scope: scopeArg(
        'Persistence scope. "actor" (default) gives every actor their own private copy of the slot — scheduled runs, manual triggers, and different members do not share state. "shared" makes the slot space-wide; use when the slot tracks a resource shared across actors.',
      ),
    }),
    run: async ({ key, content, scope }, { run, scopeFor }) => {
      await upsertPinned(
        run.packageId,
        run.spaceId,
        run.orgId,
        scopeFor(scope),
        key,
        content,
        run.id,
      );
      // `runs.checkpoint` is the per-run snapshot `run_history` reads; the
      // persistence row above keeps only the latest checkpoint per scope.
      if (key === CHECKPOINT_KEY && isPlainObject(content)) {
        await setRunCheckpoint({ orgId: run.orgId, spaceId: run.spaceId }, run.id, content);
      }
      return textResult(`Pinned slot "${key}" updated`);
    },
  }),
  defineTool({
    name: "recall_memory",
    output: recallMemoryOutputSchema,
    title: "Recall memories",
    description:
      "Search the agent's archive memories — durable facts and learnings from past runs that " +
      "are NOT visible in the system prompt by default. Pass an optional `q` to filter by " +
      "case-insensitive substring; omit it to retrieve the most recent archive memories. " +
      "Use this when looking for a fact you remember saving, or before answering a question " +
      "that depends on prior-session context. Returns JSON `{ memories: [...] }`.",
    args: z.object({
      q: z
        .string()
        .min(1)
        .max(MAX_MEMORY_CONTENT)
        .optional()
        .describe(
          "Case-insensitive substring to match against memory content (text or JSON). " +
            "Omit for an unfiltered most-recent-first slice.",
        ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(RECALL_LIMIT_MAX)
        .optional()
        .describe(
          `Max memories to return (1..${RECALL_LIMIT_MAX}, default ${RECALL_LIMIT_DEFAULT}).`,
        ),
    }),
    run: async ({ q, limit }, { run, actorScope }) => {
      const memories = await recallMemories(run.packageId, run.spaceId, actorScope, {
        query: q,
        limit,
      });
      return structuredResult({
        memories: memories.map((m) => ({
          id: m.id,
          content: m.content,
          createdAt: m.createdAt.toISOString(),
          actor_type: m.actorType,
          actor_id: m.actorId,
        })),
      });
    },
  }),
  defineTool({
    name: "run_history",
    output: runHistoryOutputSchema,
    title: "Read past runs",
    description:
      "Fetch metadata and optionally the carry-over checkpoint or final output of the agent's " +
      'most recent past runs (current run excluded). Returns JSON `{ object: "list", data: [...], hasMore }`. ' +
      "Use for trend analysis, auditing prior executions, or recovering from a failed run.",
    args: z.object({
      limit: z
        .number()
        .int()
        .min(1)
        .max(RUN_HISTORY_LIMIT_MAX)
        .optional()
        .describe(
          `Number of past runs to return (1..${RUN_HISTORY_LIMIT_MAX}, default ${RUN_HISTORY_LIMIT_DEFAULT}).`,
        ),
      fields: z
        .array(z.enum(RUN_HISTORY_FIELDS))
        .optional()
        .describe(`Optional subset of \`{${RUN_HISTORY_FIELDS.join(", ")}}\` to include per run.`),
    }),
    run: async ({ limit, fields }, { run }) => {
      const unique = [...new Set(fields ?? [])];
      // Actor isolation: `getRecentRuns` reads only the runs of the run's own
      // actor (the actor-less bucket for a scheduled run).
      const recent = await getRecentRuns(
        { orgId: run.orgId, spaceId: run.spaceId },
        run.packageId,
        actorFromIds(run.userId, run.endUserId),
        {
          ...(limit !== undefined ? { limit } : {}),
          ...(unique.length > 0 ? { fields: unique } : {}),
          excludeRunId: run.id,
        },
      );
      return structuredResult({ ...listResponse(recent) });
    },
  }),
  defineTool({
    name: "notify",
    title: "Send a notification",
    description:
      "Send an in-app notification about this run — it appears in the notification bell and opens its own page, which links to the run. " +
      "It reaches the run's recipients: the member or end-user who triggered the run, or the " +
      "organization's owners and admins for an unattended run. It is not instant: the bell shows it " +
      "when the run ends, on reconnect, or at the 5-minute poll. Each recipient receives ONE notification per run: a " +
      "second call is refused, so send it once, for what deserves attention (a result to review, a decision to make). " +
      `Title up to ${NOTIFY_TITLE_MAX} characters, message up to ${NOTIFY_MESSAGE_MAX}.`,
    args: z.object({
      title: z
        .string()
        .min(1)
        .max(NOTIFY_TITLE_MAX)
        .describe(`Short headline shown in bold (max ${NOTIFY_TITLE_MAX} characters)`),
      message: z
        .string()
        .min(1)
        .max(NOTIFY_MESSAGE_MAX)
        .describe(`Body text under the title (max ${NOTIFY_MESSAGE_MAX} characters)`),
    }),
    run: async ({ title, message }, { run }) => {
      const scope = { orgId: run.orgId, spaceId: run.spaceId };
      const target = await resolveRunRecipients(scope, run.id);
      if (!target || target.recipients.length === 0) {
        return errorResult("notify: nobody can be notified for this run; nothing was sent.");
      }
      const inserted = await createAgentMessageNotifications(scope, target.run, target.recipients, {
        title,
        message,
      });
      if (inserted === 0) {
        return errorResult(
          "notify: this run already sent its notification; a run notifies each recipient once.",
        );
      }
      return textResult(`Notification sent to ${inserted} recipient(s)`);
    },
  }),
  defineTool({
    name: "start_run",
    title: "Start a child run",
    hostedOnly: true,
    description:
      'Launch a child run of this run: an agent of this space (`kind: "agent"`, `scope` + `name`, ' +
      'optional `version` and `input`) or an inline agent (`kind: "inline"`, `manifest` + top-level ' +
      "`prompt`, optional `input`). The child acts for this run's actor in this run's space, and ends " +
      "no later than this run. An inline child holds only what this run holds: the integrations it " +
      "declares, their tools and skills must be among this run's, at the same versions, and it uses " +
      "this run's connections. By default the call waits for the child to end and returns its result " +
      "(its `output`, or else its last message) and the files it published; `wait: false` returns as " +
      "soon as it is launched, with its id, and you are told when it ends, in a message bringing that " +
      "same result: end your turn to wait for it. This run does not end while a run it launched is " +
      "still running, so cancel with `cancel_run` a child you no longer need. " +
      `At most ${RUN_TREE_MAX_LIVING_DESCENDANTS} runs of this run's tree run at once. ` +
      "By default the child works in this run's workspace: it reads the files you leave there, you " +
      "read the ones it names in its result, and what it writes under `./outputs/` is published " +
      "when this run ends. Nothing is locked, so give children running side by side paths of their " +
      'own, or `workspace: "separate"`, a workspace of its own, when they must be isolated. A ' +
      "shared launch is refused when an integration the child starts there does not run in this " +
      "workspace with the same version, connections and settings; the refusal names what differs. " +
      INLINE_MANIFEST_RULE +
      " In a child run, the default `@appstrate/platform` dependency and its `log` tool are added " +
      "only when this run holds `log`.",
    args: z.looseObject({
      kind: z.enum(["agent", "inline"]).describe("What to launch"),
      scope: z.string().optional().describe('kind "agent": the agent\'s scope, e.g. "@acme"'),
      name: z.string().optional().describe('kind "agent": the agent\'s name'),
      version: z
        .string()
        .optional()
        .describe('kind "agent": a published version; omitted, the latest'),
      input: z.record(z.string(), z.unknown()).optional().describe("The child run's input"),
      manifest: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('kind "inline": the partial AFPS manifest'),
      prompt: z.string().optional().describe('kind "inline": the task, as a top-level argument'),
      context_files: z
        .array(z.string())
        .optional()
        .describe('kind "inline": appfile:// URIs of files to give the child'),
      connection_overrides: z
        .record(z.string(), z.array(z.string()))
        .optional()
        .describe("Connection ids per integration; an inline child takes only this run's"),
      workspace: z
        .enum(["shared", "separate"])
        .optional()
        .describe('Run in this run\'s workspace ("shared", the default) or in one of its own'),
      wait: z
        .boolean()
        .optional()
        .describe(
          "Wait for the child to end (default true); false returns once it is launched, and its end is told in a message",
        ),
    }),
    run: async (args, { run }, call) => {
      if (!call.toolCallId) return errorResult("start_run: this call has no tool call id");
      try {
        const outcome = await startChildRun(
          { runId: run.id, orgId: run.orgId, spaceId: run.spaceId, toolCallId: call.toolCallId },
          args,
          call.signal,
        );
        return outcome.isError
          ? { ...structuredResult(outcome.payload), isError: true }
          : structuredResult(outcome.payload);
      } catch (err) {
        if (err instanceof ApiError && err.status < 500) return apiErrorResult(err);
        throw err;
      }
    },
  }),
  defineTool({
    name: "cancel_run",
    title: "Cancel a child run",
    hostedOnly: true,
    description:
      "Cancel a run this run launched with `start_run`, or one its child runs launched in turn, " +
      "while it is still running. Its own children are cancelled with it. Any other run is refused.",
    args: z.object({
      run_id: z.string().min(1).describe("The id of the run to cancel"),
    }),
    run: async ({ run_id }, { run }, call) => {
      try {
        const outcome = await cancelDescendantRun(
          {
            runId: run.id,
            orgId: run.orgId,
            spaceId: run.spaceId,
            toolCallId: call.toolCallId ?? "",
          },
          run_id,
        );
        return structuredResult(outcome.payload);
      } catch (err) {
        if (err instanceof ApiError && err.status < 500) return apiErrorResult(err);
        throw err;
      }
    },
  }),
];

/** A refusal the model can act on, by its code and its prose. */
function apiErrorResult(err: ApiError): CallToolResult {
  return { ...structuredResult({ code: err.code, error: err.message }), isError: true };
}

let runToolDescriptions: Map<string, string | undefined> | undefined;
const runToolDescription = (name: string): string | undefined =>
  (runToolDescriptions ??= new Map(
    runTools().map(({ descriptor }) => [descriptor.name, descriptor.description]),
  )).get(name);

/**
 * An integration resource with each tool of the runtime-bound integration described: its server
 * is this module, which lists the tools only to a run, so its catalog has no description of them.
 */
export function withRunToolDescriptions<
  T extends { manifest: unknown; tool_catalog: IntegrationToolCatalogEntry[] },
>(detail: T): T {
  if (!isRuntimeBoundIntegration(detail.manifest)) return detail;
  return {
    ...detail,
    tool_catalog: detail.tool_catalog.map((entry) => ({
      ...entry,
      description: runToolDescription(entry.name) ?? entry.description,
    })),
  };
}

/**
 * The tools bound to `run`. The run's actor decides the default persistence scope. A run executed
 * elsewhere (`hosted: false`) is not served the tools only a hosted run has.
 */
export function buildRunTools(
  run: RunToolsRun,
  opts: { hosted: boolean },
): AppstrateToolDefinition[] {
  const actorScope = scopeFromActor(actorFromIds(run.userId, run.endUserId));
  const ctx: ToolContext = {
    run,
    actorScope,
    scopeFor: (scope) => (scope === "shared" ? { type: "shared" } : actorScope),
  };
  return runTools()
    .filter((tool) => opts.hosted || !tool.hostedOnly)
    .map((tool) => tool.bind(ctx));
}

/**
 * Answer one MCP POST for `run`. The mount has already authenticated and
 * authorised it with a credential a cross-site page does not hold (the run
 * token, or the run's sink signature).
 *
 * A JSON-RPC batch is refused (MCP has no batching since protocol 2025-06-18):
 * the mounts' rate limiters charge one point per POST, which holds one message.
 */
export async function serveRunMcp(c: Context, run: RunToolsRun): Promise<Response> {
  const body = await c.req.arrayBuffer();
  const post = parseMcpPost(body);
  if (Array.isArray(post?.payload)) {
    return c.json(
      {
        jsonrpc: "2.0",
        error: { code: -32600, message: "Invalid Request: JSON-RPC batching is not supported" },
        id: null,
      },
      400,
    );
  }
  return serveDualEraPost(
    {
      tools: buildRunTools(run, { hosted: false }),
      serverInfo: RUN_TOOLS_SERVER_INFO,
      options: {},
      request: c.req.raw,
      body,
      post,
    },
    logger,
  );
}
