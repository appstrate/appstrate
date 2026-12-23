// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, spyOn } from "bun:test";
import { CHAT_FINAL_STEP_SYSTEM_PROMPT } from "@appstrate/core/chat-turn-metadata";
import { RESOURCE_BLOB_MAX_BYTES } from "@appstrate/mcp-transport";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import { fileDelivery } from "../src/file-input.ts";
import { logger } from "../src/logger.ts";
import { createTurnPdfInput, type TurnPdfInput } from "../src/pi-chat/native-pdf.ts";
import {
  GEMINI_2_5,
  GEMINI_4,
  GEMINI_API,
  GEMINI_MODELS,
  requestHook,
  sendToGemini,
  toolStep,
  userMessage,
  type GeminiPart,
} from "./gemini-request.ts";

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
  const turn = createTurnPdfInput(model, delivery);
  expect(turn.unsupported === undefined).toBe(delivery.pdf);
  return turn;
};

type Receipt = ReturnType<TurnPdfInput["add"]>;
const ref = (receipt: Receipt) => {
  if (!("reference" in receipt)) throw new Error(`not delivered: ${receipt.note}`);
  return receipt.reference;
};
const noteOf = (receipt: Receipt) => ("note" in receipt ? receipt.note : undefined);
/** The receipt `mcp-tools.ts` writes next to a delivered PDF's reference. */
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
    expect(note).toEndWith("Use an inline run to inspect the file.");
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
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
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
  const other = { ...pdf, data: btoa("%PDF-1.7\nother") };
  const user = (...parts: GeminiPart[]) => ({ role: "user", parts });
  /** A tool result as Pi writes it, the call's id only where Pi sends one. */
  const result = (model: string, id: string, response: object, ...parts: GeminiPart[]) => ({
    functionResponse: {
      name: "read",
      response,
      ...(parts.length ? { parts } : {}),
      ...(model === GEMINI_4 ? { id } : {}),
    },
  });

  /** The turns Pi puts on the wire after the model's last one, with this turn's PDFs. */
  async function sendTail(
    model: string,
    turn: TurnPdfInput,
    messages: Parameters<typeof sendToGemini>[1],
  ) {
    const { contents } = await sendToGemini(model, messages, [requestHook(turn.extension)]);
    expect(JSON.stringify(contents)).not.toContain("[pdf:");
    return contents.slice(contents.findLastIndex(({ role }) => role === "model") + 1);
  }
  const step = (
    model: string,
    ...results: {
      id: string;
      content: (typeof png | ReturnType<typeof say>)[];
      isError?: boolean;
    }[]
  ) => [
    userMessage("go"),
    ...toolStep(
      model,
      results.map((call) => ({ name: "read", ...call })),
    ),
  ];

  it.each([GEMINI_4, GEMINI_2_5])(
    "puts the user's PDF after the parts of its turn (%s)",
    async (model) => {
      const turn = turnFor(GEMINI);
      const receipt = turn.add(pdf);
      const sent = await sendTail(model, turn, [
        userMessage("earlier"),
        ...toolStep(model, [{ id: "call_0", name: "read", content: [say("plain")] }]),
        userMessage([say("Inspect the contract"), say(ref(receipt)), png]),
      ]);
      expect(sent).toEqual([
        user(result(model, "call_0", { output: "plain" })),
        user({ text: "Inspect the contract" }, wirePng, wirePdf()),
      ]);
    },
  );

  it("puts a tool's PDF inside its result on Gemini 4, in a user turn after it on Gemini 2.5", async () => {
    for (const [model, content, output] of [
      [GEMINI_4, [say(RECEIPT)], RECEIPT],
      [GEMINI_2_5, [say(RECEIPT)], RECEIPT],
      [GEMINI_4, [], "(see attached PDF)"],
      [GEMINI_2_5, [], "(see attached PDF)"],
    ] as const) {
      const turn = turnFor(GEMINI);
      const reference = say(ref(turn.add(pdf, "call_a")));
      const messages = step(model, { id: "call_a", content: [reference, ...content] });
      expect(await sendTail(model, turn, [...messages, userMessage("closing")])).toEqual([
        ...(model === GEMINI_4
          ? [user(result(model, "call_a", { output }, wirePdf()))]
          : [
              user(result(model, "call_a", { output })),
              user({ text: "Tool result PDF:" }, wirePdf()),
            ]),
        user({ text: "closing" }),
      ]);
    }
  });

  it("joins the image Pi sends for the same result, on every bundled model", async () => {
    expect(GEMINI_MODELS).toEqual(expect.arrayContaining([GEMINI_4, GEMINI_2_5]));
    const nested = new Set<boolean>();
    for (const model of GEMINI_MODELS) {
      const turn = turnFor(GEMINI);
      const reference = say(ref(turn.add(pdf, "call_a")));
      const messages = step(model, { id: "call_a", content: [say("seen"), png, reference] });
      const sent = await sendTail(model, turn, messages);
      const [{ functionResponse }] = sent[0]!.parts as [
        { functionResponse: { id?: string; parts?: GeminiPart[] } },
      ];
      const turnParts = sent[1]?.parts;
      expect(functionResponse.parts ?? turnParts?.slice(1)).toEqual([wirePng, wirePdf()]);
      expect(sent).toHaveLength(functionResponse.parts ? 1 : 2);
      nested.add(functionResponse.parts !== undefined);
      // What the encoder reads to place a PDF alone: a result with its call's id takes files.
      if (functionResponse.id !== undefined) expect(functionResponse.parts).toBeDefined();
      // Pi writes this caption: renamed, the PDF gets a turn of its own and this fails.
      else if (turnParts) expect(turnParts[0]).toEqual({ text: "Tool result image:" });
    }
    expect(nested.size).toBe(2);
  }, 30_000);

  it.each([GEMINI_4, GEMINI_2_5])(
    "keeps the PDFs of two parallel calls of one tool apart (%s)",
    async (model) => {
      const turn = turnFor(GEMINI);
      // Answered in the other order than called.
      const second = say(ref(turn.add(other, "call_b")));
      const first = say(ref(turn.add(pdf, "call_a")));
      const messages = step(
        model,
        { id: "call_a", content: [first, say("A")] },
        // The other call's reference is not this one's file.
        { id: "call_b", content: [second, say("B"), first] },
      );
      const sent = await sendTail(model, turn, messages);
      if (model === GEMINI_4) {
        expect(sent).toEqual([
          user(
            result(model, "call_a", { output: "A" }, wirePdf()),
            result(model, "call_b", { output: "B" }, wirePdf(other.data)),
          ),
        ]);
      } else {
        expect(sent).toEqual([
          user(result(model, "call_a", { output: "A" }), result(model, "call_b", { output: "B" })),
          user({ text: "Tool result PDF:" }, wirePdf(), wirePdf(other.data)),
        ]);
      }
    },
  );

  it.each([GEMINI_4, GEMINI_2_5])(
    "keeps a failed tool's text under `error` (%s)",
    async (model) => {
      const turn = turnFor(GEMINI);
      const reference = say(ref(turn.add(pdf, "call_a")));
      const [answer] = await sendTail(
        model,
        turn,
        step(model, { id: "call_a", content: [reference, say("partial")], isError: true }),
      );
      const files = model === GEMINI_4 ? [wirePdf()] : [];
      expect(answer).toEqual(user(result(model, "call_a", { error: "partial" }, ...files)));
    },
  );

  it.each([GEMINI_4, GEMINI_2_5])("drops a reference its item does not own (%s)", async (model) => {
    const turn = turnFor(GEMINI);
    const attached = say(ref(turn.add(pdf)));
    const tool = say(ref(turn.add(pdf, "call_gone")));
    const messages = step(model, { id: "call_a", content: [say("A"), attached] });
    // A tool's reference copied into a user message, a user's into a tool result.
    expect(await sendTail(model, turn, [...messages, userMessage([say("next"), tool])])).toEqual([
      user(result(model, "call_a", { output: "A" })),
      user({ text: "next" }),
    ]);
  });

  it("changes nothing else of the request", async () => {
    for (const model of [GEMINI_4, GEMINI_2_5]) {
      const turn = turnFor(GEMINI);
      const reference = say(ref(turn.add(pdf, "call_b")));
      const seen: unknown[] = [];
      const spy = (payload: unknown) => (seen.push(payload), payload);
      const messages = [
        ...step(model, { id: "call_a", content: [say("A"), png] }),
        ...toolStep(model, [
          { id: "call_b", name: "read", content: [reference], args: { note: "x" } },
        ]),
      ];
      await sendToGemini(model, messages, [spy, requestHook(turn.extension), spy]);
      const [before, after] = seen as { contents: unknown[]; config: unknown }[];
      const untouched = before!.contents.length - 1;
      expect(JSON.stringify(before)).toContain("thoughtSignature");
      for (let i = 0; i < untouched; i++) expect(after!.contents[i]).toBe(before!.contents[i]);
      expect(after!.config).toBe(before!.config);
    }
  });

  it.each([GEMINI_4, GEMINI_2_5])(
    "sends no reference and no PDF when the encoder throws (%s)",
    async (model) => {
      const turn = turnFor(GEMINI);
      const attached = say(ref(turn.add(pdf)));
      const tool = say(ref(turn.add(pdf, "call_a")));
      type Payload = { contents: unknown[] };
      const breakTurns = (payload: unknown) => ({
        ...(payload as Payload),
        contents: [null, ...(payload as Payload).contents],
      });
      const mendTurns = (payload: unknown) => ({
        ...(payload as Payload),
        contents: (payload as Payload).contents.slice(1),
      });
      const warn = spyOn(logger, "warn").mockImplementation(() => {});
      try {
        const { contents } = await sendToGemini(
          model,
          [
            userMessage([say("Read"), attached]),
            ...toolStep(model, [{ id: "call_a", name: "read", content: [say("A"), tool] }]),
          ],
          [breakTurns, requestHook(turn.extension), mendTurns],
        );
        expect(contents[0]).toEqual(user({ text: "Read" }, { text: "" }));
        expect(contents.at(-1)).toEqual(user(result(model, "call_a", { output: "A\n" })));
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    },
  );
});
