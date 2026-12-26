// SPDX-License-Identifier: Apache-2.0

/**
 * The tool layer of a conversation: the connection is the organization
 * endpoint, whose space-acting tools each take a `space_id` (a limited
 * conversation's spaces are its origin alone).
 *
 * The local `start_run` resolves the destination before launching, records it, then sends
 * it as `X-Space-Id` on the REST hops. Forwarded tools let the server resolve and record the
 * scope. Cross-space results and live file reads must be recorded before their data is shown.
 */

import { describe, expect, it } from "bun:test";
import {
  createTranscriptDriver,
  loadPiCodingAgentSdk,
  type Api,
  type ExtensionAPI,
  type HistoryModel,
} from "@appstrate/runner-pi";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";

import { isTurnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import { ACTIVE_SPACES_META_KEY, OPERATION_SPACES_META_KEY } from "@appstrate/core/mcp-spaces";
import { TOOL_PRESENTATION_META_KEY } from "@appstrate/core/mcp-presentation";
import { SKILL_DEFINITION_META_KEY } from "@appstrate/core/skill-uri";
import { platformMcpUrl } from "../../../../src/services/chat-messages/platform-connection.ts";
import { buildPlatformMcpTools } from "../../../../src/services/chat-messages/platform-tools.ts";
import type { TurnSpaces } from "../../../../src/services/chat-messages/turn-spaces.ts";
import { chatToolResponse } from "../../../../src/services/chat-messages/tool-response.ts";
import { buildConversationHistory } from "./conversation-history.ts";
import { discoverResult, modernMcpFake, RpcError } from "./modern-mcp-wire.ts";
import { MESSAGE, requestOf, messageLargeResults } from "./turn-fixture.ts";

/** Nothing listens here: a hop that escapes the injected fetch throws. */
const RUN_ID = "run_org_1";
const SPACES = [
  {
    id: "spc_alpha",
    name: "Alpha",
    role: "operator",
    permissions: ["files:read", "mcp:read", "mcp:invoke", "agents:run", "runs:read"],
  },
  {
    id: "spc_beta",
    name: "Beta",
    role: "admin",
    permissions: ["files:read", "mcp:read", "mcp:invoke", "agents:run", "runs:read"],
  },
  {
    id: "spc_runonly",
    name: "Run only",
    role: "custom",
    permissions: ["mcp:read", "mcp:invoke", "agents:run"],
  },
];

/**
 * What the stub platform refuses: a file named `…private…` (a colleague's, behind its container
 * ACL) or `…nowhere…` (missing). Every other file it serves.
 */
const REFUSED = /appfile:\/\/file_\w*(private|nowhere)/;
const PLATFORM_REFUSAL = { code: "not_found", error: "File not found" };

interface RegisteredTool {
  name: string;
  description?: string;
  parameters?: unknown;
  execute: (
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
  ) => Promise<{
    content: Array<{ type: "text"; text: string }>;
    actedSpaceIds?: readonly string[];
    terminate?: boolean;
  }>;
}

/** Everything the transport saw, in order, with the touches interleaved. */
function transcript(searchKinds?: string[]) {
  const events: string[] = [];
  /** The `searched_spaces` the stub's `search` answers with, when set. */
  const answers: {
    searched?: unknown;
    launchProblem?: Record<string, unknown>;
    invokedSpaces?: string[];
    remote?: Record<string, unknown>;
  } = {};
  const launches: Array<{ spaceHeader: string | null; body: string }> = [];
  const polls: Array<string | null> = [];
  const toolCalls: unknown[] = [];
  const json = (body: unknown, extra?: Record<string, string>) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json", ...extra },
    });

  const mcp = modernMcpFake((method, params) => {
    if (method === "server/discover") {
      return discoverResult({ capabilities: { tools: {}, resources: {} } });
    }
    if (method === "tools/list") {
      const spaceId = {
        type: "string",
        enum: SPACES.map((space) => space.id),
      };
      return {
        tools: [
          {
            name: "start_run",
            description: "Launch a run.",
            inputSchema: {
              type: "object",
              properties: { kind: { type: "string" }, space_id: spaceId },
              required: ["space_id"],
            },
          },
          {
            name: "read",
            inputSchema: {
              type: "object",
              properties: { uri: { type: "string" }, space_id: spaceId },
              required: ["space_id"],
            },
          },
          {
            name: "search",
            inputSchema: {
              type: "object",
              properties: {
                query: { type: "string" },
                ...(searchKinds
                  ? { kinds: { type: "array", items: { type: "string", enum: searchKinds } } }
                  : {}),
                space_id: spaceId,
              },
            },
          },
          {
            name: "invoke_operation",
            inputSchema: {
              type: "object",
              properties: { operation_id: { type: "string" }, space_id: spaceId },
              required: ["space_id"],
            },
          },
        ],
      };
    }
    if (method === "tools/call") {
      events.push("tools/call");
      toolCalls.push(params);
      if (answers.remote) return answers.remote;
      if (answers.launchProblem && (params as { name?: string }).name === "invoke_operation") {
        return {
          content: [
            { type: "text", text: JSON.stringify({ status: 409, body: answers.launchProblem }) },
          ],
          isError: true,
          _meta: { [ACTIVE_SPACES_META_KEY]: answers.invokedSpaces },
        };
      }
      if (REFUSED.test(JSON.stringify(params))) {
        return {
          content: [{ type: "text", text: JSON.stringify(PLATFORM_REFUSAL) }],
          isError: true,
        };
      }
      const uri = (params as { arguments?: { uri?: string } }).arguments?.uri;
      if (uri?.startsWith("skill://")) {
        return {
          content: [
            { type: "resource", resource: { uri, mimeType: "text/markdown", text: "# Tone" } },
          ],
        };
      }
      if ((params as { name?: string }).name === "search") {
        const found = {
          operations: { total: 0, items: [] },
          ...(answers.searched !== undefined ? { searched_spaces: answers.searched } : {}),
        };
        return {
          content: [{ type: "text", text: JSON.stringify(found) }],
          structuredContent: found,
        };
      }
      return { content: [{ type: "text", text: "{}" }] };
    }
    if (method === "resources/read") {
      events.push("resources/read");
      if (REFUSED.test(JSON.stringify(params))) {
        throw new RpcError(-32602, "not found", { uri: (params as { uri?: string }).uri });
      }
      return { contents: [{ uri: "x", mimeType: "text/plain", text: "body" }] };
    }
    return undefined;
  });

  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const req = requestOf(input, init);
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/mcp/")) return mcp(req);
    if (req.method === "POST" && url.pathname.endsWith("/run")) {
      events.push("launch");
      const body = await req.text();
      launches.push({ spaceHeader: req.headers.get("x-space-id"), body });
      if (answers.launchProblem) return Response.json(answers.launchProblem, { status: 409 });
      if (REFUSED.test(body)) {
        return new Response(JSON.stringify({ status: 404, detail: "File not found" }), {
          status: 404,
          headers: { "content-type": "application/problem+json" },
        });
      }
      return json({ id: RUN_ID, packageId: "@acme/demo", status: "pending" });
    }
    if (req.method === "GET" && url.pathname === `/api/runs/${RUN_ID}`) {
      polls.push(req.headers.get("x-space-id"));
      return json({ id: RUN_ID, packageId: "@acme/demo", status: "success" });
    }
    if (req.method === "GET" && url.pathname === "/api/files") return json({ data: [] });
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  const lookups: string[] = [];
  return { fetch: fetchImpl, events, launches, polls, toolCalls, lookups, answers };
}

function organizationOf(
  { events, lookups }: ReturnType<typeof transcript>,
  failingTouch?: string,
): TurnSpaces {
  return {
    spaces: SPACES,
    touch: async (spaceId) => {
      if (spaceId === failingTouch) throw new Error(`cannot record ${spaceId}`);
      events.push(`touch ${spaceId}`);
    },
    // A file id names its space here (`file_beta…` → `spc_beta`); `file_own…` is a file the
    // conversation holds and any other id is missing: both name none.
    fileSpace: async (uri) => {
      lookups.push(uri);
      events.push("lookup");
      const space = uri.match(/^appfile:\/\/file_(alpha|beta|gamma)/)?.[1];
      return space ? `spc_${space}` : undefined;
    },
    lastRuns: async () => [],
  };
}

async function tools(
  transport: ReturnType<typeof transcript>,
  failingTouch?: string,
  scope: Partial<Pick<TurnSpaces, "originSpaceId" | "spaces">> = {},
  skillDrafts?: boolean,
) {
  const built = await buildPlatformMcpTools({
    largeResults: messageLargeResults(),
    url: platformMcpUrl("org_1"),
    headers: { authorization: "Bearer loopback", "x-org-id": "org_1" },
    organization: { ...organizationOf(transport, failingTouch), ...scope },
    fileDelivery: { image: false, pdf: false },
    signal: new AbortController().signal,
    turnBudget: { deadlineAt: Date.now() + 10 * 60_000, stepCount: () => 0, runId: MESSAGE },
    fetch: transport.fetch,
    ...(skillDrafts !== undefined ? { skillDrafts } : {}),
  });
  const registered: RegisteredTool[] = [];
  const pi = {
    registerTool: (tool: RegisteredTool) => registered.push(tool),
  } as unknown as ExtensionAPI;
  for (const factory of built.extensionFactories) factory(pi);
  return {
    built,
    names: registered.map((tool) => tool.name),
    tool: (name: string) => registered.find((tool) => tool.name === name)!,
  };
}

const text = (result: { content: Array<{ text: string }> }) => result.content[0]!.text;

const userEntry = (id: string, content: string): TranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "user",
  parts: [{ type: "text", content }],
});

/** The entries the chat transcript stores for one call of `name` that finished with `result`. */
function recordedCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
  result: unknown,
): TranscriptEntry[] {
  let listener: (event: unknown) => void = () => {};
  const bodies: TranscriptEntryBody[] = [];
  createTranscriptDriver(
    { subscribe: (fn) => (listener = fn) },
    {
      onEntry: (entry) => void bodies.push(entry),
      toolResponse: (_name, result, isError) => chatToolResponse(result, isError),
    },
  );
  listener({
    type: "message_end",
    message: {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id, name, arguments: args }],
    },
  });
  listener({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError: false });
  return bodies.map((body, index) => ({ ...body, id: `e${index + 2}` }) as TranscriptEntry);
}
const REPLAY_MODEL: HistoryModel = {
  api: "openai-completions" as Api,
  provider: "openai",
  model: "preset_org",
};

describe("a forwarded tool", () => {
  it("is offered in the server's order, the run tools in the place of start_run, read_resource last", async () => {
    const { built, names } = await tools(transcript());
    try {
      expect(names).toEqual([
        "start_run",
        "continue_run",
        "read",
        "search",
        "invoke_operation",
        "read_resource",
      ]);
    } finally {
      await built.close();
    }
  });

  /** What the request of each call of the turn names as the definition of the skills. */
  const definitions = async (skillDrafts: boolean, args: Record<string, unknown> = {}) => {
    const transport = transcript();
    const { built, tool } = await tools(transport, undefined, {}, skillDrafts);
    try {
      const result = await tool("search").execute("call_1", { query: "tone", ...args });
      await tool("invoke_operation").execute("call_2", {
        operation_id: "listSkills",
        space_id: "spc_alpha",
      });
      await tool("read").execute("call_3", {
        uri: "skill://spc_alpha/acme/tone/tone/SKILL.md",
        space_id: "spc_alpha",
      });
      return {
        result,
        search: tool("search"),
        sent: (transport.toolCalls as Array<{ name: string; _meta?: Record<string, unknown> }>).map(
          ({ name, _meta }) => [name, _meta?.[SKILL_DEFINITION_META_KEY]],
        ),
      };
    } finally {
      await built.close();
    }
  };

  it("asks `search`, and no other tool, for the drafts of a turn that works on them", async () => {
    const drafts = await definitions(true);
    expect(drafts.sent).toEqual([
      ["search", "draft"],
      ["invoke_operation", undefined],
      ["read", undefined],
    ]);
    // Nothing the model reads names it.
    const { name, description, parameters } = drafts.search;
    expect(JSON.stringify([name, description, parameters, drafts.result])).not.toContain(
      SKILL_DEFINITION_META_KEY,
    );
  });

  it("asks for no draft on any other turn, whatever the model passes", async () => {
    const forged = { _meta: { [SKILL_DEFINITION_META_KEY]: "draft" } };
    expect((await definitions(false, forged)).sent).toEqual([
      ["search", undefined],
      ["invoke_operation", undefined],
      ["read", undefined],
    ]);
  });

  const remote = (meta: Record<string, unknown>, isError = false) => ({
    content: [{ type: "text", text: "platform response" }],
    _meta: meta,
    isError,
  });

  it("hands the card the platform's presentation, and the model none of it", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      const presentation = { call: "operation", method: "GET", tag: "Zebra" };
      transport.answers.remote = remote({
        [OPERATION_SPACES_META_KEY]: [],
        [TOOL_PRESENTATION_META_KEY]: presentation,
      });
      const args = { operation_id: "listModels", space_id: "spc_beta" };
      const result = await tool("invoke_operation").execute("c1", args);
      expect((result as { presentation?: unknown }).presentation).toEqual(presentation);

      // The call as the transcript stores it, and as the next turn replays it.
      const recorded = recordedCall("c1", "invoke_operation", args, result);
      const [call, response] = recorded as [TranscriptEntry, TranscriptEntry];
      expect(call).toMatchObject({
        role: "assistant",
        parts: [{ type: "tool_call", id: "c1", name: "invoke_operation", arguments: args }],
      });
      expect(response).toMatchObject({
        role: "tool",
        parts: [{ type: "tool_call_response", id: "c1", is_error: false, presentation }],
      });
      // Out of the stored response: a replay sends the response, so it must not carry the card.
      const stored = response.kind === "message" && response.role === "tool" ? response.parts : [];
      expect(JSON.stringify(stored.map((part) => part.response))).not.toContain("Zebra");
      const { estimateTokens } = await loadPiCodingAgentSdk();
      const turn = buildConversationHistory(
        [userEntry("e1", "go"), ...recorded, userEntry("e4", "ok")],
        REPLAY_MODEL,
        {
          estimateTokens,
          baseTokens: 0,
          userText: { fileDelivery: { image: false, pdf: false }, sent: new Map() },
        },
      );
      const replayed = JSON.stringify(turn.history);
      expect(replayed).toContain("platform response");
      expect(replayed).not.toContain("Zebra");
    } finally {
      await built.close();
    }
  });

  it("uses the platform's resolved space receipt even when an org-level call named a space", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      transport.answers.remote = remote({ [OPERATION_SPACES_META_KEY]: [] });
      const org = await tool("invoke_operation").execute("c1", {
        operation_id: "listModels",
        space_id: "spc_beta",
      });
      expect(org.actedSpaceIds).toEqual([]);
      transport.answers.remote = remote({ [OPERATION_SPACES_META_KEY]: ["spc_alpha"] });
      const scoped = await tool("invoke_operation").execute("c2", {
        operation_id: "getSpace",
        path_params: { spaceId: "spc_alpha" },
      });
      expect(scoped.actedSpaceIds).toEqual(["spc_alpha"]);
      expect(transport.events).toEqual(["tools/call", "tools/call"]);
    } finally {
      await built.close();
    }
  });

  it("withholds content attributed to a space the turn cannot reach", async () => {
    const transport = transcript();
    transport.answers.remote = remote({ [OPERATION_SPACES_META_KEY]: ["spc_outside"] });
    const { built, tool } = await tools(transport);
    try {
      const refused = await tool("invoke_operation").execute("c", { operation_id: "getSpace" });
      expect(JSON.parse(text(refused)).code).toBe("spaces_not_recorded");
      expect(text(refused)).not.toContain("platform response");
    } finally {
      await built.close();
    }
  });

  it("relays a missing-space refusal to the model without ending the turn", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      transport.answers.remote = remote({}, true);
      const refused = await tool("invoke_operation").execute("c", { operation_id: "listAgents" });
      expect(refused.terminate).toBeUndefined();
      expect(text(refused)).toBe("platform response");
      // The model asks the user, then calls again with the space named.
      await tool("invoke_operation").execute("again", {
        operation_id: "listAgents",
        space_id: "spc_alpha",
      });
      expect(transport.events.filter((event) => event === "tools/call")).toHaveLength(2);
    } finally {
      await built.close();
    }
  });
});

describe("launch alternatives on a conversation", () => {
  const wanted = { id: "spc_alpha", name: "An active destination" };
  const problem = { code: "missing_integration_connection", active_in_spaces: [wanted] };
  for (const name of ["invoke_operation", "start_run"]) {
    const args =
      name === "invoke_operation"
        ? { operation_id: "runAgent", space_id: "spc_beta" }
        : { kind: "agent", scope: "@acme", name: "demo", answer_to: "you", space_id: "spc_beta" };
    it(`records the spaces of the ${name} refusal before showing it`, async () => {
      const transport = transcript();
      transport.answers.launchProblem = problem;
      transport.answers.invokedSpaces = [wanted.id];
      const { built, tool } = await tools(transport);
      try {
        const result = await tool(name).execute("c", args);
        expect(JSON.parse(text(result)).body.active_in_spaces).toEqual([wanted]);
        expect(transport.events).toEqual(
          name === "invoke_operation"
            ? ["tools/call", "touch spc_alpha"]
            : ["touch spc_beta", "launch", "touch spc_alpha"],
        );
      } finally {
        await built.close();
      }
    });

    it(`withholds the ${name} result and every card if a returned space cannot be recorded`, async () => {
      const transport = transcript();
      transport.answers.launchProblem = problem;
      transport.answers.invokedSpaces = [wanted.id];
      const { built, tool } = await tools(transport, wanted.id);
      try {
        const result = await tool(name).execute("c", args);
        expect(JSON.parse(text(result))).toMatchObject({ code: "spaces_not_recorded" });
        expect(text(result)).not.toContain(wanted.name);
      } finally {
        await built.close();
      }
    });
  }

  it("suggests only spaces where the chat's local start_run can also read the run", async () => {
    const transport = transcript();
    transport.answers.launchProblem = {
      ...problem,
      active_in_spaces: [wanted, { id: "spc_runonly", name: "Run only" }],
    };
    const { built, tool } = await tools(transport);
    try {
      const result = await tool("start_run").execute("c", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
        answer_to: "you",
        space_id: "spc_beta",
      });
      expect(JSON.parse(text(result)).body.active_in_spaces).toEqual([wanted]);
      expect(text(result)).not.toContain("Run only");
    } finally {
      await built.close();
    }
  });
});

describe("the conversation's start_run", () => {
  it("takes the space from its arguments, strips it, sends it as X-Space-Id, and records it first", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      const result = await tool("start_run").execute("call_1", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
        answer_to: "you",
        space_id: "spc_beta",
      });
      expect(JSON.parse(text(result))).toMatchObject({ id: RUN_ID, status: "success" });
      // Recorded before anything was launched.
      expect(transport.events.slice(0, 2)).toEqual(["touch spc_beta", "launch"]);
      // The launch body never carries `space_id`; both REST hops name the space in the header.
      expect(transport.launches[0]!.body).not.toContain("space_id");
      expect(transport.launches[0]!.spaceHeader).toBe("spc_beta");
      expect(transport.polls).toEqual(["spc_beta"]);
    } finally {
      await built.close();
    }
  });

  it("lists the eligible destinations on a genuinely missing space and launches nothing", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      const run = tool("start_run");
      const unknown = await run.execute("c1", {
        kind: "agent",
        answer_to: "you",
        space_id: "spc_nope",
      });
      expect(JSON.parse(text(unknown)).code).toBe("unknown_space");
      const missing = await run.execute("c2", { kind: "agent", answer_to: "you" });
      expect(JSON.parse(text(missing))).toMatchObject({
        code: "missing_argument",
        accepted: ["spc_alpha", "spc_beta"],
      });
      expect(missing.terminate).toBeUndefined();
      expect(transport.events).toEqual([]);
    } finally {
      await built.close();
    }
  });

  it("refuses an unlaunchable personal destination for inline instead of trying the origin", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport, undefined, {
      originSpaceId: "spc_alpha",
      spaces: SPACES.map((s) => ({ ...s, personal: s.id === "spc_runonly" })),
    });
    try {
      const result = await tool("start_run").execute("c", { kind: "inline", answer_to: "you" });
      expect(JSON.parse(text(result)).code).toBe("not_granted");
      expect(transport.events).toEqual([]);
    } finally {
      await built.close();
    }
  });
});

describe("the conversation's forwarded tools and resources", () => {
  it("forwards the named space or omission to the platform, which records the resolved scope", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      await tool("invoke_operation").execute("c1", {
        operation_id: "listAgents",
        space_id: "spc_beta",
      });
      expect(transport.events).toEqual(["tools/call"]);
      expect(transport.toolCalls[0]).toMatchObject({
        arguments: { operation_id: "listAgents", space_id: "spc_beta" },
      });

      transport.events.length = 0;
      await tool("invoke_operation").execute("c2", { operation_id: "listAgents" });
      expect(transport.events).toEqual(["tools/call"]);
    } finally {
      await built.close();
    }
  });

  it("records, after a call that omits an optional space_id, the spaces its result says it read, and none before", async () => {
    const transport = transcript();
    transport.answers.searched = ["spc_alpha"];
    const { built, tool } = await tools(transport);
    try {
      const result = await tool("search").execute("c1", { query: "x" });
      expect(transport.events).toEqual(["tools/call", "touch spc_alpha"]);
      expect(text(result)).toContain("searched_spaces");

      // A result that lists none records none.
      transport.answers.searched = undefined;
      transport.events.length = 0;
      await tool("search").execute("c2", { query: "x" });
      expect(transport.events).toEqual(["tools/call"]);

      // The named space is recorded within the platform's pre-dispatch hook.
      transport.events.length = 0;
      await tool("search").execute("c3", { query: "x", space_id: "spc_beta" });
      expect(transport.events).toEqual(["tools/call"]);

      transport.events.length = 0;
      await tool("invoke_operation").execute("c4", { operation_id: "listAgents" });
      expect(transport.events).toEqual(["tools/call"]);
    } finally {
      await built.close();
    }
  });

  it("records the spaces a result read from what the server sent, though the model's copy drops them", async () => {
    const transport = transcript();
    const found = { operations: { total: 0, items: [] }, searched_spaces: ["spc_alpha"] };
    // A block kept from the model: its projection drops the structured payload beside it.
    transport.answers.remote = {
      content: [
        { type: "text", text: JSON.stringify(found) },
        { type: "text", text: "For the user only.", annotations: { audience: ["user"] } },
      ],
      structuredContent: found,
    };
    const { built, tool } = await tools(transport);
    try {
      const result = await tool("search").execute("c1", { query: "x" });
      expect(transport.events).toEqual(["tools/call", "touch spc_alpha"]);
      expect(result.content.map((block) => block.text).join("\n")).not.toContain(
        "For the user only.",
      );
    } finally {
      await built.close();
    }
  });

  it("withholds the result of a call that read a space outside the turn", async () => {
    const transport = transcript();
    transport.answers.searched = ["spc_alpha", "spc_elsewhere"];
    const { built, tool } = await tools(transport);
    try {
      const result = await tool("search").execute("c1", { query: "x" });
      expect(JSON.parse(text(result))).toMatchObject({ code: "spaces_not_recorded" });
      expect(text(result)).not.toContain("operations");
      expect(transport.events).toEqual(["tools/call"]);
    } finally {
      await built.close();
    }
  });

  it("withholds the result of a call whose read spaces cannot be recorded", async () => {
    const transport = transcript();
    transport.answers.searched = ["spc_beta"];
    const { built, tool } = await tools(transport, "spc_beta");
    try {
      const result = await tool("search").execute("c1", { query: "x" });
      expect(JSON.parse(text(result))).toMatchObject({ code: "spaces_not_recorded" });
      expect(text(result)).not.toContain("operations");
    } finally {
      await built.close();
    }
  });

  it("keeps the text of a skill read through `read` in the replay", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      const result = (await tool("read").execute("c1", {
        uri: "skill://spc_beta/acme/tone/tone/SKILL.md",
        space_id: "spc_beta",
      })) as { content: Array<{ text?: string }>; persistedContent?: unknown };
      expect(result.content.map((block) => block.text).join("")).toContain("# Tone");
      // No pointer stands in for it: the stored content is the text itself.
      expect(result.persistedContent).toBeUndefined();
    } finally {
      await built.close();
    }
  });

  it("records the space of a resource URI it can place, before the read", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      const read = await tool("read_resource").execute("c1", {
        uri: "skill://spc_beta/acme/tone/tone/SKILL.md",
      });
      expect(transport.events).toEqual(["touch spc_beta", "resources/read"]);
      expect(read.content.map(isTurnBudgetNoteBlock)).toEqual([false, true]);

      transport.events.length = 0;
      await tool("read_resource").execute("c2", { uri: "appfile://file_own00001" });
      expect(transport.events).toEqual(["lookup", "resources/read"]);
    } finally {
      await built.close();
    }
  });

  it("refuses a resource of a space outside the turn's like a call naming it: unread, unrecorded", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      const refused = JSON.parse(
        text(
          await tool("read_resource").execute("c1", {
            uri: "skill://spc_nope/acme/tone/tone/SKILL.md",
          }),
        ),
      );
      expect(refused).toMatchObject({
        code: "unknown_space",
        accepted: SPACES.map((space) => space.id),
      });
      expect(transport.events).toEqual([]);
    } finally {
      await built.close();
    }
  });
});

describe("the files a call names", () => {
  it("leaves forwarded file arguments to the platform and records only the local launch space", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      await tool("read").execute("c1", {
        uri: "appfile://file_beta0001",
        space_id: "spc_alpha",
        again: ["appfile://file_gamma001", { deep: "appfile://file_own00001" }],
      });
      await tool("start_run").execute("c2", {
        kind: "agent",
        scope: "@acme",
        name: "demo",
        answer_to: "you",
        space_id: "spc_beta",
        input: { doc: "appfile://file_alpha001" },
      });
      expect(transport.events.slice(0, 3)).toEqual(["tools/call", "touch spc_beta", "launch"]);
      expect(transport.events).not.toContain("touch spc_gamma");
      expect(transport.lookups).toEqual([]);
    } finally {
      await built.close();
    }
  });

  it("records the space of a file resource of the turn once it is read", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      await tool("read_resource").execute("c1", { uri: "appfile://file_beta0001" });
      expect(transport.events).toEqual(["lookup", "resources/read", "touch spc_beta"]);
    } finally {
      await built.close();
    }
  });

  it("forwards its own, an outside or a missing file unrecorded, the platform's refusal as is", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      await tool("read_resource").execute("c1", { uri: "appfile://file_own00001" });
      await tool("read_resource").execute("c2", { uri: "appfile://file_gamma001" });
      await expect(
        tool("read_resource").execute("c3", { uri: "appfile://file_nowhere01" }),
      ).rejects.toThrow();
      expect(transport.events).toEqual([
        "lookup",
        "resources/read",
        "lookup",
        "resources/read",
        "lookup",
        "resources/read",
      ]);
    } finally {
      await built.close();
    }
  });

  it("records nothing when the file is gone between the space lookup and the read (not_found)", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport);
    try {
      await expect(
        tool("read_resource").execute("c1", { uri: "appfile://file_beta_private" }),
      ).rejects.toThrow();
      expect(transport.events).toEqual(["lookup", "resources/read"]);
    } finally {
      await built.close();
    }
  });

  it("fails a file read whose space cannot be recorded: its content is not returned", async () => {
    const transport = transcript();
    const { built, tool } = await tools(transport, "spc_beta");
    try {
      await expect(
        tool("read_resource").execute("c1", { uri: "appfile://file_beta0001" }),
      ).rejects.toThrow("cannot record spc_beta");
      expect(transport.events).toEqual(["lookup", "resources/read"]);
    } finally {
      await built.close();
    }
  });
});
