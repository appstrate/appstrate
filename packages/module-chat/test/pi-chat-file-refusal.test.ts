// SPDX-License-Identifier: Apache-2.0

// The engine's real converters and encoders are driven in `pi-chat-engine-live.test.ts`; these
// payloads pin the walk itself: where a file can sit, and what is never rewritten.

import { describe, expect, it } from "bun:test";
import { payloadTooLarge } from "@appstrate/core/api-errors";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import { fileDelivery } from "../src/file-input.ts";
import { createFileRefusal } from "../src/pi-chat/file-refusal.ts";
import { createTurnPdfInput } from "../src/pi-chat/native-pdf.ts";
import {
  GEMINI_2_5,
  GEMINI_4,
  GEMINI_API,
  requestHook,
  sendToGemini,
  toolStep,
  userMessage,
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
    const announced = "(see attached image)";
    const say = (value: string) => ({ type: "text", text: value });
    const cache_control = { type: "ephemeral" };
    const url = { type: "image_url", image_url: { url: "x" } };
    const anthropic = (content: unknown) => [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content }] },
    ];
    const mistral = (content: unknown) => [{ role: "tool", toolCallId: "t", content }];
    // Tool messages are text only: the images follow in a user message.
    const completions = (content: unknown, file: unknown) => [
      { role: "tool", tool_call_id: "t", content },
      { role: "user", content: [say("Attached image(s) from tool result:"), file] },
    ];
    const pointer = say(IMAGE_POINTER);
    const cases: [string, unknown[], unknown[]][] = [
      ["anthropic-messages", anthropic([say(announced), image]), anthropic([pointer])],
      ["mistral-conversations", mistral([say(announced), url]), mistral([pointer])],
      [
        "mistral-conversations",
        mistral([say(`[tool error] ${announced}`), url]),
        mistral([say("[tool error]"), pointer]),
      ],
      ["openai-completions", completions(announced, url), completions(IMAGE_POINTER, pointer)],
      [
        "openai-completions",
        completions([{ ...say(announced), cache_control }], url),
        completions([{ ...pointer, cache_control }], pointer),
      ],
      [
        "anthropic-messages",
        anthropic([say(`Chart ${announced}`), image]),
        anthropic([say(`Chart ${announced}`), pointer]),
      ],
      [
        "anthropic-messages",
        [{ role: "user", content: [say(announced), image] }],
        [{ role: "user", content: [say(announced), pointer] }],
      ],
    ];
    for (const [api, messages, replayed] of cases) {
      const { send, fail } = harness(api);
      expect(fail({ messages }, "400 bad image")).toBe(true);
      expect(send({ messages })).toEqual({ messages: replayed });
    }
  });

  it("keeps the announcement of images it still sends", () => {
    const { send, fail } = harness();
    const content = [{ type: "text", text: "(see attached image)" }, image];
    const result = { role: "user", content: [{ type: "tool_result", content }] };
    const payload = { messages: [result, { role: "user", content: [pdf] }] };
    fail(payload, "400 bad document");
    expect((send(payload) as typeof payload).messages[0]).toEqual(result);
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
  const IMAGE_DATA = "AAAA";
  const PDF_DATA = btoa("%PDF-1.7\nrefused");
  const say = (value: string) => ({ type: "text" as const, text: value });
  const png = { type: "image" as const, mimeType: "image/png", data: IMAGE_DATA };
  const wirePng = { inlineData: { mimeType: "image/png", data: IMAGE_DATA } };
  /** Google's refusal of a request, with the content type its streaming endpoint gives it. */
  const refuse = (code: number, status: string, message: string, details?: object[]) => () =>
    new Response(JSON.stringify({ error: { code, message, status, details } }, null, 2), {
      status: code,
      headers: { "content-type": "text/event-stream" },
    });
  const INVALID_IMAGE = refuse(
    400,
    "INVALID_ARGUMENT",
    "Unable to process input image. Please retry or report in https://developers.generativeai.google/guide/troubleshooting",
  );

  /** A chat turn on `model`: Pi's requests through the turn's two hooks, in the engine's order. */
  function turnOn(
    model: string,
    content: (pdfReference: string) => Parameters<typeof toolStep>[1][number]["content"],
  ) {
    const delivery = fileDelivery({ api: GEMINI_API, input: ["text", "image"] });
    const pdfs = createTurnPdfInput({ api: GEMINI_API }, delivery);
    const receipt = pdfs.add({ name: "a.pdf", data: PDF_DATA }, "call_a");
    const turn = harness(GEMINI_API);
    // The arguments and the tool's own JSON look like files: neither is one.
    const lookalike = { inlineData: { mimeType: "image/png", data: "ARGS" } };
    const messages = [
      userMessage([say("Look"), png]),
      ...toolStep(model, [
        {
          id: "call_a",
          name: "read",
          args: { parts: [lookalike] },
          content: content("reference" in receipt ? receipt.reference : ""),
        },
      ]),
    ];
    const send = async (answer = INVALID_IMAGE) => {
      const sent = await sendToGemini(
        model,
        messages,
        [requestHook(pdfs.extension), turn.send],
        answer(),
      );
      expect(sent.contents[1]!.parts[0]!.functionCall).toMatchObject({
        args: { parts: [lookalike] },
      });
      return sent;
    };
    return { ...turn, send };
  }

  it("withholds the PDF, then the image, wherever the model takes a tool's files", async () => {
    for (const model of [GEMINI_4, GEMINI_2_5]) {
      const { send, end, settle, refusal } = turnOn(model, (reference) => [
        say("seen"),
        png,
        say(reference),
      ]);
      const id = model === GEMINI_4 ? { id: "call_a" } : {};
      const answer = (text: string, files: object[]) =>
        model === GEMINI_4
          ? [
              {
                role: "user",
                parts: [
                  {
                    functionResponse: {
                      name: "read",
                      response: { output: text },
                      ...(files.length ? { parts: files } : {}),
                      ...id,
                    },
                  },
                ],
              },
            ]
          : [
              {
                role: "user",
                parts: [{ functionResponse: { name: "read", response: { output: "seen" } } }],
              },
            ];

      const first = await send();
      expect(JSON.stringify(first.contents)).toContain(PDF_DATA);
      end("error", first.error, "google");
      expect(settle()).toEqual(REPLAY);

      const withoutPdf = await send();
      expect(withoutPdf.contents[0]!.parts).toEqual([{ text: "Look" }, wirePng]);
      expect(withoutPdf.contents.slice(2)).toEqual([
        ...answer(`seen\n${PDF_POINTER}`, [wirePng]),
        ...(model === GEMINI_4
          ? []
          : [
              {
                role: "user",
                parts: [{ text: "Tool result image:" }, wirePng, { text: PDF_POINTER }],
              },
            ]),
      ]);
      end("error", withoutPdf.error, "google");
      expect(settle()).toEqual(REPLAY);

      const withoutFiles = await send();
      expect(withoutFiles.contents[0]!.parts).toEqual([{ text: "Look" }, { text: IMAGE_POINTER }]);
      expect(withoutFiles.contents.slice(2)).toEqual([
        ...answer(`seen\n${IMAGE_POINTER}\n${PDF_POINTER}`, []),
        ...(model === GEMINI_4
          ? []
          : [
              {
                role: "user",
                parts: [
                  { text: "Tool result image:" },
                  { text: IMAGE_POINTER },
                  { text: PDF_POINTER },
                ],
              },
            ]),
      ]);
      end("stop");
      expect(refusal.withheldKinds().sort()).toEqual(["image", "pdf"]);
    }
  });

  it("puts the pointer in place of Pi's announcement of a tool's only image", async () => {
    for (const model of [GEMINI_4, GEMINI_2_5]) {
      const { send, end, settle } = turnOn(model, () => [png]);
      const answered = ({ contents }: Awaited<ReturnType<typeof send>>) =>
        contents[2]!.parts[0]!.functionResponse;
      const first = await send();
      expect(answered(first)).toMatchObject({ response: { output: "(see attached image)" } });
      end("error", first.error, "google");
      expect(settle()).toEqual(REPLAY);
      const replayed = await send();
      expect(answered(replayed)).toMatchObject({ response: { output: IMAGE_POINTER } });
      expect(JSON.stringify(replayed.contents.slice(2))).not.toContain(IMAGE_DATA);
    }
  });

  it("reads no file in a tool call's arguments nor in a tool's own JSON", () => {
    const part = { inlineData: { mimeType: "image/png", data: IMAGE_DATA } };
    const payload = {
      contents: [
        {
          role: "model",
          parts: [{ functionCall: { name: "x", args: { parts: [part], content: [part] } } }],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                name: "x",
                response: { output: JSON.stringify(part), parts: [part] },
              },
            },
          ],
        },
      ],
      config: { tools: [part] },
    };
    expect(harness(GEMINI_API).fail(payload, "400 bad")).toBe(false);
  });

  it("replays an invalid file, never a refused key, a quota, an overflow or an outage", async () => {
    const cases: [boolean, () => Response][] = [
      [true, INVALID_IMAGE],
      [true, refuse(400, "INVALID_ARGUMENT", "The document has no pages.")],
      [
        false,
        refuse(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.", [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason: "API_KEY_INVALID",
            domain: "googleapis.com",
          },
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
      [false, refuse(429, "RESOURCE_EXHAUSTED", "Resource has been exhausted (e.g. check quota).")],
      [
        false,
        refuse(
          400,
          "INVALID_ARGUMENT",
          "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).",
        ),
      ],
      [false, refuse(503, "UNAVAILABLE", "The model is overloaded. Please try again later.")],
    ];
    for (const [replayed, answer] of cases) {
      const { send, end, settle } = turnOn(GEMINI_4, () => [say("plain")]);
      const { error } = await send(answer);
      end("error", error, "google");
      expect([error, settle() !== undefined]).toEqual([error, replayed]);
    }
  });
});
