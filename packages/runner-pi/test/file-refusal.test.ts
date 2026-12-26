// SPDX-License-Identifier: Apache-2.0

// Pi's real converters and the encoders are driven by the chat's loop
// (`apps/api/test/unit/services/chat-messages/loop.test.ts`); these payloads pin the walk itself: where a file can sit, and what is never rewritten.

import { describe, expect, it } from "bun:test";
import { payloadTooLarge } from "@appstrate/core/api-errors";
import type { ExtensionAPI } from "../src/pi-sdk.ts";
import { fileDelivery } from "../src/file-input.ts";
import { createFileRefusal } from "../src/file-refusal.ts";
import { createTurnPdfInput } from "../src/pdf-input.ts";
import {
  GEMINI_4,
  GEMINI_API,
  GEMINI_LAYOUTS,
  readResult,
  requestHook,
  sendToGemini,
  toolStep,
  user,
  userMessage,
  type GeminiPart,
  type ReadCall,
} from "./gemini-request.ts";

const IMAGE_POINTER = "[image withheld: the provider rejected the request carrying it]";
const PDF_POINTER = "[PDF withheld: the provider rejected the request carrying it]";
const text = { type: "text", text: "hi" };
const image = { type: "image", source: { type: "base64", data: "AAAA" } };
const pdf = { type: "document", source: { type: "base64", data: "BBBB" } };
const withImage = { messages: [{ role: "user", content: [text, image] }] };
const responsesImage = { input: [{ role: "user", content: [{ type: "input_image" }] }] };
const completionsImage = {
  messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }],
};
const withBoth = {
  messages: [
    { role: "user", content: [text, image] },
    { role: "user", content: [text, pdf] },
  ],
};

/** A fake `pi` that records the handlers, and drives the events of one step. */
function harness(api = "anthropic-messages") {
  const refusal = createFileRefusal(api);
  const handlers = new Map<string, (event: unknown) => unknown>();
  refusal.extension({
    on(event: string, handler: (event: unknown) => unknown) {
      handlers.set(event, handler);
    },
  } as unknown as ExtensionAPI);
  /** The payload as it reaches the wire. */
  const send = (payload: unknown) =>
    handlers.get("before_provider_request")!({ payload }) ?? payload;
  /** The response Pi saw for the request, as `after_provider_response` reports it. */
  const respond = (status: number) =>
    handlers.get("after_provider_response")!({
      type: "after_provider_response",
      status,
      headers: {},
    });
  const frame = (data: unknown) => handlers.get("provider_stream_event")?.({ data });
  const end = (stopReason: string, errorMessage?: string, provider = "anthropic") =>
    handlers.get("turn_end")!({
      message: { role: "assistant", content: [], stopReason, errorMessage, provider },
    });
  const settle = (outcome = "error") =>
    handlers.get("agent_before_settle")!({
      outcome,
      context: {
        contextEntries: [
          { sourceEntry: { type: "message", id: "e1", message: { role: "user" } } },
          {
            sourceEntry: {
              type: "message",
              id: "e2",
              message: { role: "assistant", content: [], stopReason: "error" },
            },
          },
        ],
      },
    });
  /** One failed request with `payload`, settled: whether a replay was asked for. */
  const fail = (payload: unknown, error: string, provider?: string, status?: number) => {
    send(payload);
    if (status !== undefined) respond(status);
    end("error", error, provider);
    return settle() !== undefined;
  };
  return { refusal, send, respond, frame, end, settle, fail };
}

const REPLAY = {
  entries: [{ type: "context_edit", targetId: "e2", replacement: null }],
  continue: true,
};

const SILENT_FILES = { hint: "", log: { warn() {} } };

describe("which failures are replayed", () => {
  it("replays an invalid request that carried a file, a non-file 4xx included", () => {
    expect(harness().fail(withImage, "400 Invalid image data")).toBe(true);
    expect(harness().fail(withImage, "400 Unsupported parameter: 'temperature'")).toBe(true);
  });

  it("replays a failure with no status, the way Codex reports a refused file", () => {
    for (const error of [
      "Invalid file data: 'file_data'. Expected a base64-encoded data URL with a MIME type.",
      "Codex error: invalid_request_error",
    ]) {
      expect(harness("openai-codex-responses").fail(responsesImage, error)).toBe(true);
    }
  });

  // pi-ai's Codex adapter throws the body's sentence alone; only the response status names it.
  it("judges a statusless Codex failure by the response status Pi observed", () => {
    const codex = (error: string, status: number) =>
      harness("openai-codex-responses").fail(responsesImage, error, "openai-codex", status);
    expect(
      codex("You have hit your ChatGPT usage limit (plus plan). Try again in ~42 min.", 429),
    ).toBe(false);
    expect(codex("Your session has expired. Please sign in again.", 401)).toBe(false);
    expect(codex("An error occurred while processing your request.", 500)).toBe(false);
    expect(codex("Invalid request received by upstream worker", 503)).toBe(false);
    expect(codex("Invalid file data: 'file_data'.", 400)).toBe(true);
  });

  it.each(["openai-codex-responses", "openai-responses"])(
    "judges %s stream errors after HTTP 200 and resets their verdict on the next request",
    (api) => {
      const { send, respond, frame, end, settle } = harness(api);
      for (const data of [
        { type: "error", status: 503, message: "Invalid request" },
        { type: "error", error: { code: "usage_limit_reached" } },
        { type: "error", code: "invalid_api_key" },
        { type: "response.failed", response: { error: { code: "server_error" } } },
      ]) {
        send(responsesImage);
        respond(200);
        frame(data);
        end("error", "Request failed");
        expect(settle()).toBeUndefined();
      }
      send(responsesImage);
      respond(200);
      frame({ type: "error", status: 400, error: { code: "invalid_image" } });
      end("error", "Invalid file data");
      expect(settle()).toEqual(REPLAY);
    },
  );

  it("does not take a successful response's status for the failure later in its stream", () => {
    const { send, respond, end, settle } = harness("openai-codex-responses");
    send(responsesImage);
    respond(200);
    end("error", "Codex error: invalid_request_error");
    expect(settle()).toBeDefined();
  });

  it("does not carry a status over to the next request", () => {
    const { send, respond, end, settle } = harness("openai-codex-responses");
    send(responsesImage);
    respond(429);
    send(responsesImage);
    end("error", "Codex error: invalid_request_error");
    expect(settle()).toBeDefined();
  });

  it("does not replay a failure that carried no file", () => {
    expect(harness().fail({ messages: [{ role: "user", content: [text] }] }, "400 bad")).toBe(
      false,
    );
  });

  it("finds files in each API's shapes, nested tool outputs included", () => {
    const cases: [string, unknown][] = [
      [
        "anthropic-messages",
        { messages: [{ role: "user", content: [{ type: "tool_result", content: [image] }] }] },
      ],
      ["openai-completions", completionsImage],
      ["mistral-conversations", completionsImage],
      [
        "openai-completions",
        { messages: [{ role: "user", content: [{ type: "file", file: { file_data: "x" } }] }] },
      ],
      [
        "openai-responses",
        { input: [{ type: "function_call_output", output: [{ type: "input_file" }] }] },
      ],
      ["openai-responses", responsesImage],
    ];
    for (const [api, payload] of cases) expect(harness(api).fail(payload, "400 bad")).toBe(true);
  });

  it("reads only the API's own part types, and nothing on an API it has none for", () => {
    expect(harness("anthropic-messages").fail(completionsImage, "400 bad")).toBe(false);
    expect(harness("mistral-conversations").fail(withBoth, "400 bad")).toBe(false);
    const { send, fail } = harness("bedrock-converse-stream");
    expect(fail(withImage, "400 bad")).toBe(false);
    expect(send(withImage)).toBe(withImage);
  });

  it("never reads a file in tool schemas or in a tool call's arguments", () => {
    const noFile = {
      tools: [{ type: "file" }],
      messages: [{ role: "assistant", content: [{ type: "tool_use", input: { type: "image" } }] }],
    };
    expect(harness().fail(noFile, "400 bad")).toBe(false);
  });

  it("does not replay the llm-proxy's body limit, an overflow, auth, throttling or a 5xx", () => {
    // What the OpenAI SDK makes of the problem+json `bodyLimit` answers (`apps/api`).
    const problem = payloadTooLarge("Request body exceeds the 10485760-byte limit").toProblemDetail(
      "req_1",
    );
    for (const error of [
      `413 ${JSON.stringify(problem)}`,
      "400 prompt is too long: 250000 tokens > 200000 maximum",
      "401 invalid x-api-key",
      "429 Too many requests",
      "503 Service unavailable",
      "408 Request Timeout",
      "409 Conflict",
      "fetch failed",
      "Connection error.",
      "Codex response failed: stream disconnected before completion",
    ]) {
      expect(harness().fail(withImage, error)).toBe(false);
    }
  });

  it("does not replay Cerebras's bodyless overflow, as Pi reads it", () => {
    for (const error of ["400 status code (no body)", "413 status code (no body)"]) {
      expect(harness("openai-completions").fail(completionsImage, error, "cerebras")).toBe(false);
    }
  });

  it("does not replay a stopped turn", () => {
    const { send, end, settle } = harness();
    send(withImage);
    end("error", "400 Could not process image");
    expect(settle("aborted")).toBeUndefined();
  });
});

describe("the replay", () => {
  it("withholds the refused kind for the rest of the turn and names it on success", () => {
    const { refusal, send, end, fail } = harness();
    expect(fail(withImage, "400 Could not process image")).toBe(true);
    expect(send(withImage)).toEqual({
      messages: [{ role: "user", content: [text, { type: "text", text: IMAGE_POINTER }] }],
    });
    end("stop");
    expect(refusal.withheldKinds()).toEqual(["image"]);
    expect(refusal.originalError()).toBeUndefined();
    // A later request of the same turn.
    expect(JSON.stringify(send(withImage))).not.toContain("AAAA");
  });

  it("writes the pointer in the Responses text type and keeps the cache mark", () => {
    const { send, fail } = harness("openai-responses");
    const marked = { type: "input_image", image_url: "x", cache_control: { type: "ephemeral" } };
    fail({ input: [{ role: "user", content: [marked] }] }, "400 bad image");
    expect(send({ input: [{ role: "user", content: [marked] }] })).toEqual({
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: IMAGE_POINTER, cache_control: { type: "ephemeral" } },
          ],
        },
      ],
    });
  });

  it("never rewrites a tool call's arguments", () => {
    const { send, fail } = harness();
    const call = { type: "tool_use", id: "t1", name: "x", input: { content: [image] } };
    const payload = { messages: [{ role: "assistant", content: [call] }, withImage.messages[0]] };
    fail(payload, "400 bad image");
    expect((send(payload) as typeof payload).messages[0]).toEqual(payload.messages[0]);
  });

  // Pi writes the announcement itself in the Gemini case below.
  it("drops pi-ai's announcement of a tool's images with them, and no other text", () => {
    const say = (value: string) => ({ type: "text", text: value });
    const announced = say("(see attached image)");
    const pointer = say(IMAGE_POINTER);
    const cache_control = { type: "ephemeral" };
    const url = { type: "image_url", image_url: { url: "x" } };
    const message = (...content: unknown[]) => ({ role: "user", content });
    const anthropic = (...content: unknown[]) =>
      message({ type: "tool_result", tool_use_id: "t", content });
    const tool = (content: unknown) => ({ role: "tool", tool_call_id: "t", content });
    const caption = say("Attached image(s) from tool result:");
    const cases: [string, unknown[], unknown[]][] = [
      ["anthropic-messages", [anthropic(announced, image)], [anthropic(pointer)]],
      [
        "mistral-conversations",
        [tool([say(`[tool error] ${announced.text}`), url])],
        [tool([say("[tool error]"), pointer])],
      ],
      // Tool messages are text only: the images follow in a user message.
      [
        "openai-completions",
        [tool(announced.text), message(caption, url)],
        [tool(IMAGE_POINTER), message(caption, pointer)],
      ],
      [
        "openai-completions",
        [tool([{ ...announced, cache_control }]), message(caption, url)],
        [tool([{ ...pointer, cache_control }]), message(caption, pointer)],
      ],
      [
        "anthropic-messages",
        [anthropic(say(`Chart ${announced.text}`), image)],
        [anthropic(say(`Chart ${announced.text}`), pointer)],
      ],
      ["anthropic-messages", [message(announced, image)], [message(announced, pointer)]],
      // The PDF goes first: the image is still sent.
      [
        "anthropic-messages",
        [anthropic(announced, image), message(pdf)],
        [anthropic(announced, image), message(say(PDF_POINTER))],
      ],
    ];
    for (const [api, messages, replayed] of cases) {
      const { send, fail } = harness(api);
      expect(fail({ messages }, "400 bad file")).toBe(true);
      expect(send({ messages })).toEqual({ messages: replayed });
    }
  });

  it("succeeds when Pi's own retry of a transiently failed replay succeeds", () => {
    const { refusal, send, end, settle, fail } = harness();
    fail(withImage, "400 Could not process image");
    send(withImage);
    end("error", "503 Service unavailable");
    // Pi retries the 503 itself before settling; that retry succeeds.
    send(withImage);
    end("stop");
    expect(settle("completed")).toBeUndefined();
    expect(refusal.withheldKinds()).toEqual(["image"]);
  });

  it("reports the replay's own error when it fails otherwise", () => {
    const { refusal, send, end, settle, fail } = harness();
    fail(withImage, "400 Could not process image");
    send(withImage);
    end("error", "503 Service unavailable");
    expect(settle()).toBeUndefined();
    expect(refusal.originalError()).toBeUndefined();
    expect(refusal.withheldKinds()).toEqual([]);
  });

  it("keeps the first error when the replay is refused the same way", () => {
    const { refusal, send, end, settle, fail } = harness();
    fail(withImage, "400 Unsupported parameter: 'temperature'");
    send(withImage);
    end("error", "400 Unsupported parameter: 'temperature' (again)");
    expect(settle()).toBeUndefined();
    expect(refusal.withheldKinds()).toEqual([]);
    expect(refusal.originalError()).toBe("400 Unsupported parameter: 'temperature'");
  });

  it("keeps the first error when a statusless failure is refused statusless again", () => {
    const { refusal, send, end, settle, fail } = harness("openai-codex-responses");
    fail(responsesImage, "Codex error: invalid_request_error");
    send(responsesImage);
    end("error", "Codex error: invalid_request_error");
    expect(settle()).toBeUndefined();
    expect(refusal.originalError()).toBe("Codex error: invalid_request_error");
  });

  it("reports the replay's own error when it fails in another category", () => {
    const { refusal, send, end, settle, fail } = harness();
    fail(withImage, "400 Could not process image");
    send(withImage);
    end("error", "Codex error: invalid_request_error");
    expect(settle()).toBeUndefined();
    expect(refusal.originalError()).toBeUndefined();
  });

  it("forgets the chain when a stop lands during the replay", () => {
    const { refusal, send, end, settle, fail } = harness();
    fail(withImage, "400 Could not process image");
    send(withImage);
    end("aborted");
    expect(settle("aborted")).toBeUndefined();
    expect(refusal.withheldKinds()).toEqual([]);
    expect(refusal.originalError()).toBeUndefined();
  });
});

describe("a request carrying an image and a PDF", () => {
  it("withholds the PDF alone first, and names only it when that replay succeeds", () => {
    const { refusal, send, end, fail } = harness();
    expect(fail(withBoth, "400 Could not process the document")).toBe(true);
    const replayed = JSON.stringify(send(withBoth));
    expect(replayed).toContain("AAAA");
    expect(replayed).not.toContain("BBBB");
    expect(replayed).toContain(PDF_POINTER);
    end("stop");
    expect(refusal.withheldKinds()).toEqual(["pdf"]);
  });

  it("then withholds both when the PDF-less replay is refused too, at most twice", () => {
    const { refusal, send, end, settle, fail } = harness();
    expect(fail(withBoth, "400 Could not process image")).toBe(true);
    send(withBoth);
    end("error", "400 Could not process image");
    expect(settle()).toEqual(REPLAY);
    const replayed = JSON.stringify(send(withBoth));
    expect(replayed).not.toContain("AAAA");
    expect(replayed).not.toContain("BBBB");
    end("stop");
    expect(refusal.withheldKinds().sort()).toEqual(["image", "pdf"]);
  });

  it("stops after the second replay and keeps the first error", () => {
    const { refusal, send, end, settle, fail } = harness();
    fail(withBoth, "400 first");
    send(withBoth);
    end("error", "400 second");
    settle();
    send(withBoth);
    end("error", "400 third");
    expect(settle()).toBeUndefined();
    expect(refusal.withheldKinds()).toEqual([]);
    expect(refusal.originalError()).toBe("400 first");
  });
});

describe("on Gemini", () => {
  const PDF_DATA = btoa("%PDF-1.7\nrefused");
  const say = (value: string) => ({ type: "text" as const, text: value });
  const png = { type: "image" as const, mimeType: "image/png", data: "AAAA" };
  const wirePng = { inlineData: { mimeType: "image/png", data: "AAAA" } };
  /** Google's refusal of a request, with the content type its streaming endpoint gives it. */
  const refuse = (code: number, status: string, message: string, details?: object[]) =>
    new Response(JSON.stringify({ error: { code, message, status, details } }, null, 2), {
      status: code,
      headers: { "content-type": "text/event-stream" },
    });
  const invalidImage = () =>
    refuse(
      400,
      "INVALID_ARGUMENT",
      "Unable to process input image. Please retry or report in https://developers.generativeai.google/guide/troubleshooting",
    );

  /** A chat turn on `model`: Pi's requests through the turn's two hooks, in the engine's order. */
  function turnOn(model: string, content: (pdfReference: string) => ReadCall["content"]) {
    const delivery = fileDelivery({ api: GEMINI_API, input: ["text", "image"] });
    const pdfs = createTurnPdfInput({ api: GEMINI_API }, delivery, SILENT_FILES);
    const receipt = pdfs.add({ name: "a.pdf", data: PDF_DATA }, "call_a");
    const turn = harness(GEMINI_API);
    // A tool call's arguments that look like a file.
    const args = { parts: [{ inlineData: { mimeType: "image/png", data: "ARGS" } }] };
    const messages = [
      userMessage([say("Look"), png]),
      ...toolStep(model, {
        args,
        content: content("reference" in receipt ? receipt.reference : ""),
      }),
    ];
    const hooks = [requestHook(pdfs.extension), turn.send];
    const send = async (answer = invalidImage()) => {
      const sent = await sendToGemini(model, messages, hooks, answer);
      expect(sent.contents[1]!.parts[0]!.functionCall).toMatchObject({ args });
      return sent;
    };
    /** One request, refused then settled. */
    const refused = async (answer?: Response) => {
      const { contents, error } = await send(answer);
      turn.end("error", error, "google");
      return { contents, settled: turn.settle() };
    };
    return { ...turn, send, refused };
  }

  it.each(GEMINI_LAYOUTS)(
    "withholds the PDF, then the image, wherever the model takes a tool's files (%s)",
    async (model) => {
      const { send, refused, end, refusal } = turnOn(model, (pdf) => [say("seen"), png, say(pdf)]);
      const caption = { text: "Tool result image:" };
      const answered = (output: string, files: object[], followUp: object[]) =>
        model === GEMINI_4
          ? [user(readResult(model, { output }, files as GeminiPart[]))]
          : [
              user(readResult(model, { output: "seen" })),
              user(caption, ...(followUp as GeminiPart[])),
            ];

      const first = await refused();
      expect(JSON.stringify(first.contents)).toContain(PDF_DATA);
      expect(first.settled).toEqual(REPLAY);

      const withoutPdf = await refused();
      expect(withoutPdf.contents[0]).toEqual(user({ text: "Look" }, wirePng));
      expect(withoutPdf.contents.slice(2)).toEqual(
        answered(`seen\n${PDF_POINTER}`, [wirePng], [wirePng, { text: PDF_POINTER }]),
      );
      expect(withoutPdf.settled).toEqual(REPLAY);

      const pointers = [{ text: IMAGE_POINTER }, { text: PDF_POINTER }];
      const withoutFiles = await send();
      expect(withoutFiles.contents[0]).toEqual(user({ text: "Look" }, { text: IMAGE_POINTER }));
      expect(withoutFiles.contents.slice(2)).toEqual(
        answered(`seen\n${IMAGE_POINTER}\n${PDF_POINTER}`, [], pointers),
      );
      end("stop");
      expect(refusal.withheldKinds().sort()).toEqual(["image", "pdf"]);
    },
  );

  it.each(GEMINI_LAYOUTS)(
    "puts the pointer in place of Pi's announcement of a tool's only image (%s)",
    async (model) => {
      const { refused } = turnOn(model, () => [png]);
      const outputs = [];
      for (const { contents } of [await refused(), await refused()]) {
        outputs.push(contents[2]!.parts[0]!.functionResponse);
      }
      expect(outputs).toMatchObject([
        { response: { output: "(see attached image)" } },
        { response: { output: IMAGE_POINTER } },
      ]);
    },
  );

  it("reads no file in a tool call's arguments nor in a tool's own JSON", () => {
    const response = { output: JSON.stringify(wirePng), parts: [wirePng] };
    const args = { parts: [wirePng], content: [wirePng] };
    const payload = {
      contents: [
        { role: "model", parts: [{ functionCall: { name: "read", args } }] },
        user(readResult(GEMINI_4, response)),
      ],
      config: { tools: [wirePng] },
    };
    expect(harness(GEMINI_API).fail(payload, "400 bad")).toBe(false);
  });

  it("replays an invalid file, never a refused key, a quota, an overflow or an outage", async () => {
    const keyInvalid = {
      "@type": "type.googleapis.com/google.rpc.ErrorInfo",
      reason: "API_KEY_INVALID",
      domain: "googleapis.com",
    };
    const overflow =
      "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).";
    const cases: [boolean, Response][] = [
      [true, invalidImage()],
      [
        false,
        refuse(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.", [
          keyInvalid,
        ]),
      ],
      [
        false,
        refuse(
          429,
          "RESOURCE_EXHAUSTED",
          "You exceeded your current quota, please check your plan and billing details.",
        ),
      ],
      [false, refuse(400, "INVALID_ARGUMENT", overflow)],
      [false, refuse(503, "UNAVAILABLE", "The model is overloaded. Please try again later.")],
    ];
    for (const [replayed, answer] of cases) {
      const { settled } = await turnOn(GEMINI_4, () => [say("plain")]).refused(answer);
      expect([answer.status, settled !== undefined]).toEqual([answer.status, replayed]);
    }
  });
});
