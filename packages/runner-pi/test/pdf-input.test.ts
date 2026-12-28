// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, spyOn } from "bun:test";
import { CHAT_FINAL_STEP_SYSTEM_PROMPT } from "@appstrate/core/chat-turn-metadata";
import { RESOURCE_BLOB_MAX_BYTES } from "@appstrate/mcp-transport";
import type { ExtensionAPI, Message } from "../src/pi-sdk.ts";
import { fileDelivery } from "../src/file-input.ts";
import { createTurnPdfInput, type TurnPdfInput } from "../src/pdf-input.ts";
import {
  GEMINI_4,
  GEMINI_API,
  GEMINI_LAYOUTS,
  GEMINI_MODELS,
  readResult,
  requestHook,
  sendToGemini,
  toolStep,
  user,
  userMessage,
  type GeminiPart,
} from "./gemini-request.ts";

const HOST = { hint: "Use an inline run to inspect the file.", log: { warn() {} } };

type Payload = Record<string, unknown[]>;

/** The request payload after the turn's `before_provider_request` hook, read under `key`. */
function serialize(turn: TurnPdfInput, key: string, items: unknown[]) {
  let hook!: (event: { payload: Payload }) => Payload | undefined;
  turn.extension({
    on(event, callback) {
      expect(event).toBe("before_provider_request");
      hook = callback as typeof hook;
    },
  } as ExtensionAPI);
  return hook({ payload: { [key]: items } })?.[key] ?? items;
}

const transform = (turn: TurnPdfInput, input: unknown[]) => serialize(turn, "input", input);

interface TestModel {
  api: string;
  input: string[] | null;
  compat?: unknown;
}

/** The turn the engine builds for a model. */
const turnFor = (model: TestModel) => {
  const delivery = fileDelivery(model);
  const turn = createTurnPdfInput(model, delivery, HOST);
  expect(turn.unsupported === undefined).toBe(delivery.pdf);
  return turn;
};

type Receipt = ReturnType<TurnPdfInput["add"]>;
const ref = (receipt: Receipt) => {
  if (!("reference" in receipt)) throw new Error(`not delivered: ${receipt.note}`);
  return receipt.reference;
};
const noteOf = (receipt: Receipt) => ("note" in receipt ? receipt.note : undefined);
/** The receipt the MCP server's `read` writes next to a delivered PDF's reference. */
const RECEIPT = '{"note":"File read for this turn."}';

const VISION: TestModel = { api: "openai-responses", input: ["text", "image"] };

const pdf = { name: "contract.pdf", data: btoa("%PDF-1.7\ncontract") };
const nativeFile = {
  type: "input_file",
  filename: pdf.name,
  file_data: `data:application/pdf;base64,${pdf.data}`,
};

describe("openai-responses", () => {
  it("keeps attached and tool-returned PDFs on their source through the tool-less closing prompt", () => {
    const turn = turnFor(VISION);
    const attachment = turn.add(pdf);
    const tool = turn.add(pdf, "call_1|fc_1");
    const text = (value: string) => ({ type: "input_text", text: value });
    const prompt = {
      role: "user",
      content: [text("Inspect the contract"), text(ref(attachment))],
    };
    const historyPrompt = { role: "user", content: [text("[pdf:earlier turn, gone]")] };
    const historyResult = { type: "function_call_output", call_id: "call_1", output: RECEIPT };
    // Responses joins the Pi text blocks of a tool-only result into a single string.
    const result = { ...historyResult, output: `${ref(tool)}\n${RECEIPT}` };
    const closing = { role: "user", content: [text(CHAT_FINAL_STEP_SYSTEM_PROMPT)] };
    const input = [historyPrompt, historyResult, prompt, result, closing];
    const wire = transform(turn, input);
    expect(wire).toEqual([
      historyPrompt,
      historyResult,
      { ...prompt, content: [text("Inspect the contract"), nativeFile] },
      { ...result, output: [text(RECEIPT), nativeFile] },
      closing,
    ]);
    expect(JSON.stringify(input)).not.toContain(pdf.data);
    expect(JSON.stringify(wire)).not.toContain(ref(tool));
    expect(JSON.stringify(wire)).not.toContain(ref(attachment));
    const unrelated = [historyPrompt, historyResult, closing];
    expect(transform(turn, unrelated)).toEqual(unrelated);
    expect(transform(turnFor(VISION), input)).toEqual(input);
  });

  it("attaches a PDF to its own call only, a grammar tool's output included, and drops a foreign reference", () => {
    const turn = turnFor(VISION);
    const mine = turn.add(pdf, "call_a|fc_a");
    const text = (value: string) => ({ type: "input_text", text: value });
    // Call B carries call A's reference: it is not B's file, and it never reaches the wire as text.
    const other = {
      type: "function_call_output",
      call_id: "call_b",
      output: `B ${ref(mine)}`,
    };
    const custom = { type: "custom_tool_call_output", call_id: "call_a", output: ref(mine) };
    const assistant = { role: "assistant", content: [{ type: "output_text", text: "done" }] };
    const plain = { role: "user", content: [text("no reference here ")] };
    const wire = transform(turn, [other, custom, assistant, plain]);
    expect(wire).toEqual([
      { ...other, output: [text("B")] },
      { ...custom, output: [nativeFile] },
      assistant,
      plain,
    ]);
    expect(JSON.stringify(wire)).not.toContain("[pdf:");
  });

  it("sends a Codex call's PDF in the Responses shape, keyed by its call_id", () => {
    const turn = turnFor({ api: "openai-codex-responses", input: null });
    const tool = turn.add(pdf, "call_c|fc_c");
    const item = { type: "function_call_output", call_id: "call_c", output: ref(tool) };
    expect(transform(turn, [item])).toEqual([{ ...item, output: [nativeFile] }]);
  });
});

it("caps cumulative file bytes before sending, including across function calls", () => {
  const turn = turnFor(VISION);
  const full = { ...pdf, data: Buffer.alloc(RESOURCE_BLOB_MAX_BYTES).toString("base64") };
  const receipt = turn.add(full, "first|item");
  ref(receipt);
  expect(turn.add(full, "first|item")).toBe(receipt);
  expect(noteOf(turn.add(pdf, "second|item"))).toContain("size limit");
  expect(noteOf(turnFor(VISION).add({ ...full, data: full.data + "AAAA" }))).toContain(
    "size limit",
  );
});

it("reports a PDF the turn does not deliver, with its cause, without exposing it as text", () => {
  const cases: [TestModel, string][] = [
    [{ api: "mistral-conversations", input: ["text", "image"] }, "has no PDF input format"],
    // Providers read a PDF's pages as images: a text-only model reads none.
    [{ api: "openai-responses", input: ["text"] }, "declared without image input"],
  ];
  for (const [model, cause] of cases) {
    const turn = turnFor(model);
    expect(turn.unsupported).toContain(cause);
    const note = noteOf(turn.add(pdf))!;
    expect(note).toBe(turn.unsupported!);
    expect(note).toEndWith(HOST.hint);
    expect(note).not.toContain(pdf.data);
    const input = [{ role: "user", content: note }];
    expect(transform(turn, input)).toEqual(input);
  }
});

const CACHE = { type: "ephemeral" };
const text = (value: string) => ({ type: "text", text: value });

describe("anthropic-messages", () => {
  const ANTHROPIC: TestModel = { api: "anthropic-messages", input: ["text", "image"] };
  const document = {
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: pdf.data },
  };
  const messages = (turn: TurnPdfInput, items: unknown[]) => serialize(turn, "messages", items);

  it("appends the attached PDF to its user message and keeps the cache mark on the last block", () => {
    const turn = turnFor(ANTHROPIC);
    const attachment = turn.add(pdf);
    const earlier = { role: "user", content: "earlier question" };
    const assistant = { role: "assistant", content: [text("ok")] };
    // pi-ai turns the last user message's string into blocks and marks the last one.
    const prompt = {
      role: "user",
      content: [text("Inspect the contract"), { ...text(ref(attachment)), cache_control: CACHE }],
    };
    const wire = messages(turn, [earlier, assistant, prompt]);
    expect(wire).toEqual([
      earlier,
      assistant,
      {
        role: "user",
        content: [text("Inspect the contract"), { ...document, cache_control: CACHE }],
      },
    ]);
    expect(wire[0]).toBe(earlier);
    expect(wire[1]).toBe(assistant);
    // String content, as pi-ai writes a user message it does not mark.
    expect(messages(turn, [{ role: "user", content: ref(attachment) }])).toEqual([
      { role: "user", content: [document] },
    ]);
  });

  it("puts a tool's PDF in its own tool_result, never in another call's", () => {
    const turn = turnFor(ANTHROPIC);
    const mine = turn.add(pdf, "toolu_a");
    const result = (id: string, content: unknown, extra = {}) => ({
      type: "tool_result",
      tool_use_id: id,
      content,
      is_error: false,
      ...extra,
    });
    const step = {
      role: "user",
      content: [
        result("toolu_a", `${ref(mine)}\n${RECEIPT}`),
        result("toolu_b", `B ${ref(mine)}`),
        result("toolu_c", "untouched", { cache_control: CACHE }),
      ],
    };
    const wire = messages(turn, [step]);
    expect(wire).toEqual([
      {
        role: "user",
        content: [
          result("toolu_a", [text(RECEIPT), document]),
          result("toolu_b", [text("B")]),
          result("toolu_c", "untouched", { cache_control: CACHE }),
        ],
      },
    ]);
    expect(JSON.stringify(wire)).not.toContain("[pdf:");
  });

  it("sends no reference and no PDF when the encoder throws", () => {
    const turn = turnFor(ANTHROPIC);
    const mine = turn.add(pdf);
    // A null block beside the marked reference: re-marking the rewritten content throws.
    const prompt = {
      role: "user",
      content: [null, { ...text(`Inspect ${ref(mine)}`), cache_control: CACHE }],
    };
    const warn = spyOn(HOST.log, "warn").mockImplementation(() => {});
    try {
      // Every request of the turn runs the hook again; the turn warns once.
      const serializeTwice = () => [messages(turn, [prompt]), messages(turn, [prompt])];
      for (const wire of serializeTwice()) {
        expect(wire).toEqual([
          { role: "user", content: [null, { ...text("Inspect "), cache_control: CACHE }] },
        ]);
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(pdf.data);
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves a request that references no PDF untouched", () => {
    const turn = turnFor(ANTHROPIC);
    turn.add(pdf);
    const items = [
      { role: "user", content: "hello" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] },
    ];
    const wire = messages(turn, items);
    items.forEach((item, i) => expect(wire[i]).toBe(item));
  });
});

describe("openai-completions", () => {
  const COMPLETIONS: TestModel = { api: "openai-completions", input: ["text", "image"] };
  const BRIDGED: TestModel = { ...COMPLETIONS, compat: { requiresAssistantAfterToolResult: true } };
  const file = {
    type: "file",
    file: { filename: pdf.name, file_data: `data:application/pdf;base64,${pdf.data}` },
  };
  const messages = (turn: TurnPdfInput, items: unknown[]) => serialize(turn, "messages", items);
  const calls = { role: "assistant", content: null, tool_calls: [{ id: "call_a" }] };
  const tool = (id: string, content: unknown) => ({ role: "tool", content, tool_call_id: id });
  const caption = text("Attached PDF(s) from tool result:");
  const pdfMessage = { role: "user", content: [caption, file] };
  const imageFollowUp = {
    role: "user",
    content: [
      text("Attached image(s) from tool result:"),
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
    ],
  };
  const bridge = { role: "assistant", content: "I have processed the tool results." };

  it("adds the attached PDF as a file part and keeps the cache mark on the last text part", () => {
    const turn = turnFor(COMPLETIONS);
    const attachment = turn.add(pdf);
    const prompt = {
      role: "user",
      content: [text("Inspect the contract"), { ...text(ref(attachment)), cache_control: CACHE }],
    };
    expect(messages(turn, [prompt])).toEqual([
      { role: "user", content: [{ ...text("Inspect the contract"), cache_control: CACHE }, file] },
    ]);
    expect(messages(turn, [{ role: "user", content: ref(attachment) }])).toEqual([
      { role: "user", content: [file] },
    ]);
  });

  it("moves a tool's PDF out of the text-only tool message into a user message after the run", () => {
    const turn = turnFor(COMPLETIONS);
    const mine = turn.add(pdf, "call_a");
    const next = { role: "user", content: "next" };
    const wire = messages(turn, [
      calls,
      tool("call_a", `${ref(mine)}\n${RECEIPT}`),
      tool("call_b", `B ${ref(mine)}`),
      next,
    ]);
    expect(wire).toEqual([calls, tool("call_a", RECEIPT), tool("call_b", "B"), pdfMessage, next]);
  });

  it("joins pi-ai's tool image message, bridged or not", () => {
    for (const model of [COMPLETIONS, BRIDGED]) {
      const turn = turnFor(model);
      const mine = turn.add(pdf, "call_a");
      const bridging = model.compat ? [bridge] : [];
      const run = [calls, tool("call_a", ref(mine)), ...bridging];
      expect(messages(turn, [...run, imageFollowUp])).toEqual([
        calls,
        tool("call_a", "(see attached PDF)"),
        ...bridging,
        { ...imageFollowUp, content: [...imageFollowUp.content, file] },
      ]);
    }
  });

  it("bridges its own PDF message when the provider requires an assistant after tool results", () => {
    const turn = turnFor(BRIDGED);
    const mine = turn.add(pdf, "call_a");
    const next = { role: "user", content: "next" };
    expect(messages(turn, [calls, tool("call_a", ref(mine)), bridge, next])).toEqual([
      calls,
      tool("call_a", "(see attached PDF)"),
      bridge,
      pdfMessage,
      bridge,
      next,
    ]);
  });

  it("hands pi-ai's cache mark from the last tool message to the PDF message that now ends the request", () => {
    for (const model of [COMPLETIONS, BRIDGED]) {
      const turn = turnFor(model);
      const mine = turn.add(pdf, "call_a");
      // pi-ai marks the last conversation message, here the tool message, as a text part.
      const marked = tool("call_a", [{ ...text(ref(mine)), cache_control: CACHE }]);
      expect(messages(turn, [calls, marked])).toEqual([
        calls,
        tool("call_a", "(see attached PDF)"),
        ...(model.compat ? [bridge] : []),
        { role: "user", content: [{ ...caption, cache_control: CACHE }, file] },
      ]);
    }
    // A tool message that only drops a foreign reference keeps its mark.
    const turn = turnFor(COMPLETIONS);
    const mine = turn.add(pdf, "call_a");
    const foreign = tool("call_b", [{ ...text(`B ${ref(mine)}`), cache_control: CACHE }]);
    expect(messages(turn, [calls, foreign])).toEqual([
      calls,
      tool("call_b", [{ ...text("B"), cache_control: CACHE }]),
    ]);
  });

  it("leaves a request that references no PDF untouched", () => {
    const turn = turnFor(COMPLETIONS);
    turn.add(pdf, "call_a");
    const items = [calls, tool("call_a", "plain"), imageFollowUp, { role: "user", content: "x" }];
    const wire = messages(turn, items);
    expect(wire).toHaveLength(items.length);
    items.forEach((item, i) => expect(wire[i]).toBe(item));
  });
});

describe("google-generative-ai", () => {
  const GEMINI: TestModel = { api: GEMINI_API, input: ["text", "image"] };
  const wirePdf = (data = pdf.data) => ({ inlineData: { mimeType: "application/pdf", data } });
  const png = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
  const wirePng = { inlineData: { mimeType: "image/png", data: "AAAA" } };
  const say = (value: string) => ({ type: "text" as const, text: value });

  /** The turns Pi puts on the wire after the model's last one, with this turn's PDFs. */
  async function sendTail(model: string, turn: TurnPdfInput, messages: Message[]) {
    const { contents } = await sendToGemini(model, messages, [requestHook(turn.extension)]);
    expect(JSON.stringify(contents)).not.toContain("[pdf:");
    return contents.slice(contents.findLastIndex(({ role }) => role === "model") + 1);
  }

  describe.each(GEMINI_LAYOUTS)("%s", (model) => {
    it("puts the user's PDF after the parts of its turn, and drops a reference its item does not own", async () => {
      const turn = turnFor(GEMINI);
      const attached = say(ref(turn.add(pdf)));
      const tool = say(ref(turn.add(pdf, "call_gone")));
      const sent = await sendTail(model, turn, [
        userMessage("earlier"),
        ...toolStep(model, { content: [say("A"), attached] }),
        userMessage([say("Inspect the contract"), attached, tool, png]),
      ]);
      expect(sent).toEqual([
        user(readResult(model, { output: "A" })),
        user({ text: "Inspect the contract" }, wirePng, wirePdf()),
      ]);
    });

    it("puts a tool's PDF inside its result on Gemini 4, in a user turn after it on Gemini 2.5", async () => {
      for (const [content, isError, response] of [
        [[say(RECEIPT)], false, { output: RECEIPT }],
        [[], false, { output: "(see attached PDF)" }],
        [[say("partial")], true, { error: "partial" }],
      ] as const) {
        const turn = turnFor(GEMINI);
        const reference = say(ref(turn.add(pdf, "call_a")));
        const sent = await sendTail(model, turn, [
          userMessage("go"),
          ...toolStep(model, { content: [reference, ...content], isError }),
          userMessage("closing"),
        ]);
        expect(sent).toEqual([
          ...(model === GEMINI_4
            ? [user(readResult(model, response, [wirePdf()]))]
            : [user(readResult(model, response)), user({ text: "Tool result PDF:" }, wirePdf())]),
          user({ text: "closing" }),
        ]);
      }
    });

    it("keeps the PDFs of two parallel calls of one tool apart", async () => {
      const turn = turnFor(GEMINI);
      const other = { ...pdf, data: btoa("%PDF-1.7\nother") };
      // Answered in the other order than called.
      const second = say(ref(turn.add(other, "call_b")));
      const first = say(ref(turn.add(pdf, "call_a")));
      const sent = await sendTail(model, turn, [
        userMessage("go"),
        ...toolStep(
          model,
          { content: [first, say("A")] },
          // The other call's reference is not this one's file.
          { id: "call_b", content: [second, say("B"), first] },
        ),
      ]);
      const results = (...files: GeminiPart[][]) =>
        user(
          readResult(model, { output: "A" }, files[0]),
          readResult(model, { output: "B" }, files[1], "call_b"),
        );
      expect(sent).toEqual(
        model === GEMINI_4
          ? [results([wirePdf()], [wirePdf(other.data)])]
          : [results(), user({ text: "Tool result PDF:" }, wirePdf(), wirePdf(other.data))],
      );
    });

    it("changes nothing else of the request", async () => {
      const turn = turnFor(GEMINI);
      const reference = say(ref(turn.add(pdf, "call_b")));
      const seen: unknown[] = [];
      const spy = (payload: unknown) => (seen.push(payload), payload);
      const messages = [
        userMessage("go"),
        ...toolStep(model, { content: [say("A"), png] }),
        ...toolStep(model, { id: "call_b", content: [reference], args: { note: "x" } }),
      ];
      await sendToGemini(model, messages, [spy, requestHook(turn.extension), spy]);
      const [before, after] = seen as { contents: unknown[]; config: unknown }[];
      const untouched = before!.contents.length - 1;
      expect(JSON.stringify(before)).toContain("thoughtSignature");
      for (let i = 0; i < untouched; i++) expect(after!.contents[i]).toBe(before!.contents[i]);
      expect(after!.config).toBe(before!.config);
    });
  });

  it("joins the image Pi sends for the same result, on every bundled model", async () => {
    expect(GEMINI_MODELS).toEqual(expect.arrayContaining(GEMINI_LAYOUTS));
    const nested = new Set<boolean>();
    for (const model of GEMINI_MODELS) {
      const turn = turnFor(GEMINI);
      const reference = say(ref(turn.add(pdf, "call_a")));
      const sent = await sendTail(model, turn, [
        userMessage("go"),
        ...toolStep(model, { content: [say("seen"), png, reference] }),
      ]);
      const { id, parts } = sent[0]!.parts[0]!.functionResponse as {
        id?: string;
        parts?: GeminiPart[];
      };
      // Pi writes this caption: renamed, the PDF gets a turn of its own and this fails.
      const caption = { text: "Tool result image:" };
      expect(parts ? [caption, ...parts] : sent[1]!.parts).toEqual([caption, wirePng, wirePdf()]);
      expect(sent).toHaveLength(parts ? 1 : 2);
      // What the encoder reads to place a PDF alone: a result with its call's id takes files.
      if (id !== undefined) expect(parts).toBeDefined();
      nested.add(parts !== undefined);
    }
    expect(nested.size).toBe(2);
  }, 30_000);

  it("keeps the request's abort signal when the encoder throws", () => {
    const turn = turnFor(GEMINI);
    const config = { abortSignal: new AbortController().signal };
    const contents = [null, user({ text: `Read ${ref(turn.add(pdf))}` })];
    const warn = spyOn(HOST.log, "warn").mockImplementation(() => {});
    try {
      const sent = requestHook(turn.extension)({ contents, config }) as { config: unknown };
      expect<unknown>(sent).toEqual({ contents: [null, user({ text: "Read " })], config });
      expect(sent.config).toBe(config);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});
