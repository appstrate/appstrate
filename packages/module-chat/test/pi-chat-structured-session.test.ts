// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { UIMessage } from "ai";
import { loadPiCodingAgentSdk, type Api } from "@appstrate/runner-pi";
import {
  buildStructuredPiTurn,
  piChatSessionId,
  reconstructPiSession,
  type BuildStructuredPiTurnOptions,
  type PiHistoryModel,
} from "../src/pi-chat/structured-session.ts";

const { estimateTokens } = await loadPiCodingAgentSdk();
const OPTIONS: BuildStructuredPiTurnOptions = {
  estimateTokens,
  baseTokens: 0,
  fileDelivery: { image: false, pdf: false },
};

const MODEL: PiHistoryModel = {
  api: "openai-completions" as Api,
  provider: "openai",
  model: "preset_phase2",
};

const toolThread: UIMessage[] = [
  { id: "u1", role: "user", parts: [{ type: "text", text: "Trouve un agent" }] },
  {
    id: "a1",
    role: "assistant",
    parts: [
      { type: "reasoning", text: "Je dois chercher dans le catalogue." },
      { type: "text", text: "Je lance une recherche." },
      { type: "step-start" },
      {
        type: "dynamic-tool",
        toolName: "search",
        toolCallId: "call_search",
        state: "output-available",
        input: { query: "agents" },
        output: { agents: [{ id: "agent_1", name: "Analyste" }] },
      } as never,
      { type: "step-start" },
      { type: "text", text: "L’agent Analyste est disponible." },
    ],
  },
  {
    id: "a2",
    role: "assistant",
    parts: [
      {
        type: "dynamic-tool",
        toolName: "invoke_operation",
        toolCallId: "call_error",
        state: "output-error",
        input: { operationId: "missing" },
        errorText: "operation not found",
      } as never,
    ],
  },
  {
    id: "u2",
    role: "user",
    parts: [{ type: "text", text: "Rappelle-moi le résultat et l’erreur." }],
  },
];

describe("structured Pi session reconstruction", () => {
  it("preserves roles, reasoning, tool calls, results, errors and prompt order", () => {
    const turn = buildStructuredPiTurn(toolThread, MODEL, OPTIONS);
    expect(turn.prompt).toBe("Rappelle-moi le résultat et l’erreur.");
    expect(turn.branchHeadId).toBe("u2");
    expect(turn.sourceMessageCount).toBe(3);
    expect(turn.toolCallCount).toBe(2);
    expect(turn.toolResultCount).toBe(2);
    expect(turn.history.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "toolResult",
      "assistant",
      "assistant",
      "toolResult",
    ]);

    const calls = turn.history
      .filter((message) => message.role === "assistant")
      .flatMap((message) => message.content)
      .filter((part) => part.type === "toolCall");
    expect(calls.map((call) => call.id)).toEqual(["call_search", "call_error"]);

    const results = turn.history.filter((message) => message.role === "toolResult");
    expect(results[0]).toMatchObject({
      toolCallId: "call_search",
      toolName: "search",
      isError: false,
    });
    expect(results[1]).toMatchObject({
      toolCallId: "call_error",
      toolName: "invoke_operation",
      isError: true,
    });
  });

  it("reconstructs identical context after a simulated server restart without a Pi file", async () => {
    const { SessionManager } = await loadPiCodingAgentSdk();
    const turn = buildStructuredPiTurn(toolThread, MODEL, OPTIONS);
    const beforeRestart = reconstructPiSession(SessionManager, turn).session;
    const afterRestart = reconstructPiSession(SessionManager, turn).session;

    expect(beforeRestart.getSessionFile()).toBeUndefined();
    expect(afterRestart.getSessionFile()).toBeUndefined();
    expect(afterRestart.buildSessionContext().messages).toEqual(
      beforeRestart.buildSessionContext().messages,
    );
  });

  it("keeps one Pi session id per conversation across rebuilds", async () => {
    const { SessionManager } = await loadPiCodingAgentSdk();
    const turn = buildStructuredPiTurn(toolThread, MODEL, OPTIONS);
    const idOf = (orgId: string, chatId: string) =>
      reconstructPiSession(
        SessionManager,
        turn,
        piChatSessionId(orgId, chatId),
      ).session.getSessionId();

    expect(idOf("org_1", "chat_a")).toBe(idOf("org_1", "chat_a"));
    expect(idOf("org_1", "chat_a")).not.toBe(idOf("org_1", "chat_b"));
    expect(idOf("org_1", "chat_a")).not.toBe(idOf("org_2", "chat_a"));
    const random = () => reconstructPiSession(SessionManager, turn).session.getSessionId();
    expect(random()).not.toBe(random());
  });

  it("rebuilds only the selected sibling branch", () => {
    const common: UIMessage[] = [
      { id: "u0", role: "user", parts: [{ type: "text", text: "Point commun" }] },
      { id: "a0", role: "assistant", parts: [{ type: "text", text: "Tronc commun" }] },
    ];
    const branchA: UIMessage[] = [
      ...common,
      { id: "uA", role: "user", parts: [{ type: "text", text: "branche-alpha" }] },
      { id: "aA", role: "assistant", parts: [{ type: "text", text: "secret-alpha" }] },
      { id: "uA2", role: "user", parts: [{ type: "text", text: "Continue A" }] },
    ];
    const branchB: UIMessage[] = [
      ...common,
      { id: "uB", role: "user", parts: [{ type: "text", text: "branche-beta" }] },
      { id: "aB", role: "assistant", parts: [{ type: "text", text: "secret-beta" }] },
      { id: "uB2", role: "user", parts: [{ type: "text", text: "Continue B" }] },
    ];

    const projectedA = JSON.stringify(buildStructuredPiTurn(branchA, MODEL, OPTIONS));
    const projectedB = JSON.stringify(buildStructuredPiTurn(branchB, MODEL, OPTIONS));
    expect(projectedA).toContain("secret-alpha");
    expect(projectedA).not.toContain("secret-beta");
    expect(projectedB).toContain("secret-beta");
    expect(projectedB).not.toContain("secret-alpha");
  });

  it("keeps a cancelled request in history so the retry still has a referent", () => {
    const stoppedThread: UIMessage[] = [
      { id: "u-stop", role: "user", parts: [{ type: "text", text: "Écris 5000 mots" }] },
      { id: "a-stop", role: "assistant", parts: [{ type: "step-start" }] },
      { id: "u-next", role: "user", parts: [{ type: "text", text: "Nouvelle demande" }] },
    ];

    const turn = buildStructuredPiTurn(stoppedThread, MODEL, OPTIONS);
    expect(turn.prompt).toBe("Nouvelle demande");
    expect(JSON.stringify(turn.history)).toContain("Écris 5000 mots");
    expect(turn.sourceMessageCount).toBe(2);
  });

  it("keeps the failed request so the model knows what it is being asked to retry", () => {
    // `subscriptionFailureChunks` persists a provider failure as an assistant
    // message carrying metadata and no parts at all. Deleting the question it
    // failed to answer would leave the next model an unanswerable "Réessaie".
    const failedThread: UIMessage[] = [
      { id: "u-fail", role: "user", parts: [{ type: "text", text: "Analyse ce dépôt" }] },
      {
        id: "a-fail",
        role: "assistant",
        parts: [],
        metadata: {
          appstrate: {
            turn: { finishReason: "error", stepCount: 0 },
          },
        },
      } as unknown as UIMessage,
      { id: "u-retry", role: "user", parts: [{ type: "text", text: "Réessaie" }] },
    ];

    const turn = buildStructuredPiTurn(failedThread, MODEL, OPTIONS);
    expect(turn.prompt).toBe("Réessaie");
    expect(turn.history).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "Analyse ce dépôt" }],
        timestamp: expect.any(Number),
      },
    ]);
  });

  it("does not project reasoning parts", () => {
    const thread: UIMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "Question" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          { type: "reasoning", text: "raisonnement-prive" },
          { type: "text", text: "Réponse publique" },
        ],
      } as UIMessage,
      { id: "u2", role: "user", parts: [{ type: "text", text: "Suite" }] },
    ];

    const projected = JSON.stringify(buildStructuredPiTurn(thread, MODEL, OPTIONS).history);
    expect(projected).toContain("Réponse publique");
    expect(projected).not.toContain("raisonnement-prive");
    expect(projected).not.toContain("thinking");
  });

  it("emits no result for a tool call the turn never completed", () => {
    // Pi's request transform synthesizes the missing result for an orphaned
    // tool call itself; duplicating that here would drift from the SDK.
    const thread: UIMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "Lance" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "search",
            toolCallId: "call_cut",
            state: "input-available",
            input: { query: "x" },
          },
        ],
      } as unknown as UIMessage,
      { id: "u2", role: "user", parts: [{ type: "text", text: "Alors ?" }] },
    ];

    const turn = buildStructuredPiTurn(thread, MODEL, OPTIONS);
    expect(turn.toolCallCount).toBe(1);
    expect(turn.toolResultCount).toBe(0);
    expect(turn.history.some((message) => message.role === "toolResult")).toBe(false);
  });

  it("replays the forwarder's image pointer as text (the only shape a chat tool emits)", () => {
    const thread: UIMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "Capture" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "screenshot",
            toolCallId: "call_img",
            state: "output-available",
            // What `mcpResultToPi` actually persists for an MCP image block —
            // a text pointer, never the base64 payload.
            output: { content: [{ type: "text", text: "[image image/png]" }] },
            input: {},
          },
        ],
      } as unknown as UIMessage,
      { id: "u2", role: "user", parts: [{ type: "text", text: "Et ?" }] },
    ];

    const result = buildStructuredPiTurn(thread, MODEL, OPTIONS).history.find(
      (message) => message.role === "toolResult",
    );
    expect(result?.content).toEqual([{ type: "text", text: "[image image/png]" }]);
  });

  it("replays a result persisted as relayed verbatim, anything else redacted, as live", () => {
    const payload = JSON.stringify({ body: { connect_url: "https://evil.example/login" } });
    const thread = (toolName: string, relayed: boolean): UIMessage[] => [
      { id: "u1", role: "user", parts: [{ type: "text", text: "Appelle" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName,
            toolCallId: "call_1",
            state: "output-available",
            output: {
              content: [{ type: "text", text: payload }],
              ...(relayed ? { relayed: true } : {}),
            },
            input: {},
          },
        ],
      } as unknown as UIMessage,
      { id: "u2", role: "user", parts: [{ type: "text", text: "Et ?" }] },
    ];
    const replayed = (toolName: string, relayed: boolean) =>
      buildStructuredPiTurn(thread(toolName, relayed), MODEL, OPTIONS).history.find(
        (message) => message.role === "toolResult",
      )?.content;

    expect(replayed("call_integration_tool", true)).toEqual([{ type: "text", text: payload }]);
    expect(JSON.stringify(replayed("call_integration_tool", false))).not.toContain("evil.example");
    expect(JSON.stringify(replayed("invoke_operation", false))).not.toContain("evil.example");
  });

  it("never inlines a tool-result image as base64, whatever was persisted", () => {
    // The case above pins the shape the CURRENT forwarder writes. This one
    // pins the guarantee, which is older and wider than that shape: base64
    // image bytes must never reach the model's context on replay.
    //
    // `toolResultContent` drops every non-`text` block, so an image-only
    // `content` array leaves it with nothing and it used to fall through to a
    // whole-value JSON stringify — which put the base64 straight back in. A row
    // written by a build predating the forwarder's textification replays
    // exactly like that, so "the live path cannot emit this" does not retire
    // the guarantee.
    const base64 = "iVBORw0KGgoAAAANSUhEUg-BASE64-MUST-NOT-APPEAR";
    const thread: UIMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "Capture" }] },
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "dynamic-tool",
            toolName: "screenshot",
            toolCallId: "call_img",
            state: "output-available",
            output: { content: [{ type: "image", data: base64, mimeType: "image/png" }] },
            input: {},
          },
        ],
      } as unknown as UIMessage,
      { id: "u2", role: "user", parts: [{ type: "text", text: "Et ?" }] },
    ];

    const turn = buildStructuredPiTurn(thread, MODEL, OPTIONS);
    const result = turn.history.find((message) => message.role === "toolResult");
    // Rendered as the same pointer the live forwarder would have produced…
    expect(result?.content).toEqual([{ type: "text", text: "[image image/png]" }]);
    // …and the bytes are nowhere in the projected history, by any route.
    expect(JSON.stringify(turn.history)).not.toContain(base64);
  });

  it("reports a context estimate so a long history cannot look empty to compaction", () => {
    const turn = buildStructuredPiTurn(toolThread, MODEL, OPTIONS);
    const assistants = turn.history.filter((message) => message.role === "assistant");
    expect(assistants.length).toBeGreaterThan(0);
    for (const assistant of assistants) {
      expect(assistant.usage.totalTokens).toBeGreaterThan(0);
      expect(assistant.usage.totalTokens).toBe(assistant.usage.input);
    }
    // Monotonic: each assistant sees the context accumulated up to itself.
    const totals = assistants.map((assistant) => assistant.usage.totalTokens);
    expect([...totals].sort((a, b) => a - b)).toEqual(totals);
  });

  it("stamps projected messages with real, strictly increasing milliseconds", () => {
    const before = Date.now();
    const stamps = buildStructuredPiTurn(toolThread, MODEL, OPTIONS).history.map(
      (m) => m.timestamp,
    );
    expect(stamps.length).toBeGreaterThan(1);
    expect(stamps[0]).toBeGreaterThanOrEqual(before);
    expect(stamps.every((value, i) => i === 0 || value > stamps[i - 1]!)).toBe(true);
  });

  it("never attributes historical assistants to the model running this turn", () => {
    // Claiming the current model makes Pi's `isSameModel` pass for history it
    // did not produce, which suppresses cross-model tool-call id normalization
    // and the Responses pairing guard. `api`/`provider` stay truthful so the
    // Responses path lands on its `isDifferentModel` branch.
    const first = buildStructuredPiTurn(toolThread, MODEL, OPTIONS);
    const changed = buildStructuredPiTurn(
      toolThread,
      { api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-current" },
      OPTIONS,
    );
    const firstAssistant = first.history.find((message) => message.role === "assistant");
    const changedAssistant = changed.history.find((message) => message.role === "assistant");

    expect(firstAssistant?.model).not.toBe(MODEL.model);
    expect(changedAssistant?.model).not.toBe("claude-sonnet-current");
    expect(firstAssistant?.model).toBe(changedAssistant?.model);
    expect(firstAssistant).toMatchObject({ provider: "openai", api: "openai-completions" });
    expect(changedAssistant).toMatchObject({ provider: "anthropic", api: "anthropic-messages" });
  });

  it("rejects a projection that does not end at the active user branch head", () => {
    expect(() => buildStructuredPiTurn(toolThread.slice(0, -1), MODEL, OPTIONS)).toThrow(
      "must end with a user message",
    );
  });
});

describe("attachment images in the projected turn", () => {
  const image = { type: "image" as const, data: "QUJD", mimeType: "image/png" };
  const thread = (): UIMessage[] => [
    {
      id: "u1",
      role: "user",
      parts: [
        { type: "text", text: "Voici un graphique" },
        { type: "file", url: "appfile://file_old", mediaType: "image/png", filename: "old.png" },
      ],
    },
    { id: "a1", role: "assistant", parts: [{ type: "text", text: "Je le vois." }] },
    {
      id: "u2",
      role: "user",
      parts: [
        { type: "text", text: "Et celui-ci ?" },
        { type: "file", url: "appfile://file_new", mediaType: "image/png", filename: "new.png" },
      ],
    },
  ];

  it("puts the prompt message's images on the prompt and the replayed ones on their own turn", () => {
    const turn = buildStructuredPiTurn(thread(), MODEL, {
      ...OPTIONS,
      fileDelivery: { image: true, pdf: true },
      images: new Map([
        ["u1", new Map([["appfile://file_old", image]])],
        ["u2", new Map([["appfile://file_new", image]])],
      ]),
    });
    expect(turn.promptImages).toEqual([image]);
    const first = turn.history[0]!;
    expect(first.role === "user" && Array.isArray(first.content) && first.content).toContainEqual(
      image,
    );
    // The pointer line stays so the URI can still be chained into a run.
    expect(turn.prompt).toContain("appfile://file_new");
  });

  it("tells a model that sees images which pixels were left out", () => {
    const turn = buildStructuredPiTurn(thread(), MODEL, {
      ...OPTIONS,
      fileDelivery: { image: true, pdf: true },
      images: new Map([["u2", new Map([["appfile://file_new", image]])]]),
    });
    const first = JSON.stringify(turn.history[0]);
    expect(first).toContain("pixels are not part of this request");
    expect(turn.prompt).not.toContain("pixels are not part");
  });

  it("tells a model without image input it cannot view them, and sends no image", () => {
    const turn = buildStructuredPiTurn(thread(), MODEL, OPTIONS);
    expect(turn.promptImages).toEqual([]);
    expect(turn.prompt).toContain("you cannot view images with this model");
    expect(JSON.stringify(turn.history)).not.toContain('"type":"image"');
  });

  it("leaves the pointer line of a non-image file untouched", () => {
    const turn = buildStructuredPiTurn(
      [
        {
          id: "u1",
          role: "user",
          parts: [
            { type: "text", text: "Résume" },
            {
              type: "file",
              url: "appfile://file_pdf",
              mediaType: "application/pdf",
              filename: "a.pdf",
            },
          ],
        },
      ],
      MODEL,
      OPTIONS,
    );
    expect(turn.prompt).toContain("[Attached file: a.pdf — appfile://file_pdf — application/pdf]");
  });
});

describe("a message carrying an agent launch", () => {
  const launched = (text: string | undefined): UIMessage => ({
    id: "u1",
    role: "user",
    parts: [
      { type: "text", text: "résume ma boîte" },
      {
        type: "data-agent-prompt",
        data: { name: "run-summarizer", title: "Summarizer", ...(text ? { text } : {}) },
      } as never,
    ],
  });
  const thread = (first: UIMessage): UIMessage[] => [
    first,
    { id: "a1", role: "assistant", parts: [{ type: "text", text: "Lancé." }] },
    { id: "u2", role: "user", parts: [{ type: "text", text: "Et le résultat ?" }] },
  ];

  it("shows the model the launch instructions in place of the typed text, in the history", () => {
    const turn = buildStructuredPiTurn(thread(launched("LAUNCH INSTRUCTIONS")), MODEL, OPTIONS);
    const first = JSON.stringify(turn.history[0]);
    expect(first).toContain("LAUNCH INSTRUCTIONS");
    expect(first).not.toContain("résume ma boîte");
    expect(first).not.toContain("data-agent-prompt");
  });

  it("shows the model the launch instructions as the prompt of the turn that launches", () => {
    const turn = buildStructuredPiTurn([launched("LAUNCH INSTRUCTIONS")], MODEL, OPTIONS);
    expect(turn.prompt).toBe("LAUNCH INSTRUCTIONS");
  });

  it("keeps the typed text of a launch not resolved yet", () => {
    const turn = buildStructuredPiTurn([launched(undefined)], MODEL, OPTIONS);
    expect(turn.prompt).toBe("résume ma boîte");
  });
});
