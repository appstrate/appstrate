// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dropOldInlineImages, inlineImageBudgetExtension } from "../src/inline-image-budget.ts";
import { createIsolatedResourceLoader } from "../src/isolated-resource-loader.ts";
import { loadPiCodingAgentSdk } from "../src/pi-sdk.ts";
import type { ExtensionAPI } from "../src/index.ts";

type Block = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type Msg = { role: string; content: Block[] };

const image = (bytes: number, tag = "i"): Block => ({
  type: "image",
  data: tag.repeat(bytes),
  mimeType: "image/png",
});
const text = (t: string): Block => ({ type: "text", text: t });
const toolResult = (...content: Block[]): Msg => ({ role: "toolResult", content });
const assistant: Msg = { role: "assistant", content: [text("next")] };
/** One LLM turn per argument: the images its tools returned, then the assistant's reply. */
const turns = (...sizes: number[][]): Msg[] =>
  sizes.flatMap((images) => [...images.map((bytes) => toolResult(image(bytes))), assistant]);
/** The images still sent out of all of them, oldest first: `x` dropped, `o` sent. */
const sent = (messages: Msg[], budget: number) =>
  (dropOldInlineImages(messages, budget) ?? messages)
    .flatMap((m) => m.content)
    .flatMap((b) => (b.type === "image" ? ["o"] : isOmitted(b) ? ["x"] : []))
    .join("");
const isOmitted = (b: Block | undefined) =>
  b?.type === "text" && b.text.startsWith("[image omitted from this request");

describe("dropOldInlineImages", () => {
  it("returns undefined when there are no images", () => {
    expect(dropOldInlineImages([{ role: "user", content: [text("hi")] }], 10)).toBeUndefined();
  });

  it("returns undefined when every image fits", () => {
    expect(dropOldInlineImages([toolResult(image(4)), toolResult(image(5))], 10)).toBeUndefined();
  });

  it("replaces the older images beyond the budget and keeps the newest", () => {
    const messages: Msg[] = [
      toolResult(text("a"), image(6, "a"), text("pointer a")),
      { role: "assistant", content: [text("thinking")] },
      toolResult(image(6, "b"), text("pointer b")),
      toolResult(image(6, "c"), text("pointer c")),
    ];
    const out = dropOldInlineImages(messages, 10)!;
    expect(out).toHaveLength(4);
    expect(out[3]).toBe(messages[3]!);
    expect(out[1]).toBe(messages[1]!);
    expect(isOmitted(out[2]!.content[0])).toBe(true);
    expect(out[2]!.content[1]).toEqual(text("pointer b"));
    expect(out[0]!.content.map((b) => b.type)).toEqual(["text", "text", "text"]);
    expect(isOmitted(out[0]!.content[1])).toBe(true);
    expect(out[0]!.content[2]).toEqual(text("pointer a"));
  });

  it("drops every image older than the last one dropped, however small", () => {
    expect(sent(turns([1], [9], [5]), 10)).toBe("xxo");
  });

  it("drops earlier turns' images down to half the budget, then none until it is reached again", () => {
    const sizes = Array.from({ length: 12 }, () => [2]);
    const history = sizes.map((_, n) => sent(turns(...sizes.slice(0, n + 1)), 10));
    expect(history.slice(4, 9)).toEqual(["ooooo", "xxxxoo", "xxxxooo", "xxxxoooo", "xxxxooooo"]);
    expect(history[9]).toBe("xxxxxxxxoo");
  });

  it("sends every image of the current turn that fits the budget, unseen by the model yet", () => {
    // Together they pass the half the earlier turns are cut down to: only the earlier ones go.
    expect(sent(turns([2], [2], [3, 3, 3]), 10)).toBe("xxooo");
    // Beyond the budget by themselves: the newest that fit.
    expect(sent(turns([2], [4, 4, 4]), 10)).toBe("xxoo");
  });

  it("changes nothing it sent before on a turn that stays within the budget", () => {
    const messages = turns([3], [3], [3], [3], [3]);
    const before = dropOldInlineImages(messages, 10)!;
    const after = dropOldInlineImages([...messages, ...turns([3])], 10)!;
    expect(after.slice(0, before.length)).toEqual(before);
  });

  it("keeps the later image of two in one tool result and drops the earlier", () => {
    const out = dropOldInlineImages([toolResult(image(6, "a"), image(6, "b"))], 10)!;
    expect(isOmitted(out[0]!.content[0])).toBe(true);
    expect(out[0]!.content[1]).toEqual(image(6, "b"));
  });

  it("never brings back a dropped image nor sends more than the budget, whatever the sizes", () => {
    const sizes = [[3], [7, 1], [9], [2, 2, 2], [], [12], [1], [4, 6], [5], [5, 5, 5], [1], [1]];
    let previous = "";
    sizes.forEach((_, n) => {
      const upTo = sizes.slice(0, n + 1);
      const now = sent(turns(...upTo), 10);
      [...previous].forEach((mark, i) => mark === "x" && expect(now[i]).toBe("x"));
      const bytes = upTo.flat().filter((_size, i) => now[i] === "o");
      const total = bytes.reduce((sum, size) => sum + size, 0);
      expect(total <= 10 || bytes.length === 1, `turn ${n}: ${bytes}`).toBe(true);
      previous = now;
    });
  });

  it("keeps the newest image even when it alone exceeds the budget", () => {
    expect(dropOldInlineImages([toolResult(image(50))], 10)).toBeUndefined();
  });

  it("leaves user-message images alone", () => {
    const user: Msg = { role: "user", content: [image(50)] };
    expect(dropOldInlineImages([user, toolResult(image(8))], 10)).toBeUndefined();
  });

  it("does not mutate the input messages", () => {
    const messages = [toolResult(image(8)), toolResult(image(8))];
    const snapshot = structuredClone(messages);
    const first = messages[0]!;
    const firstContent = first.content;
    dropOldInlineImages(messages, 10);
    expect(messages).toEqual(snapshot);
    expect(messages[0]).toBe(first);
    expect(messages[0]!.content).toBe(firstContent);
  });
});

describe("inlineImageBudgetExtension", () => {
  it("registers a context handler that applies the transform", () => {
    const handlers = new Map<string, (event: unknown) => unknown>();
    const pi = {
      on: (event: string, handler: (event: unknown) => unknown) => handlers.set(event, handler),
    } as unknown as ExtensionAPI;
    inlineImageBudgetExtension(pi);
    const handler = handlers.get("context")!;
    expect(handler).toBeDefined();

    const big = 3 * 1024 * 1024;
    const result = handler({
      type: "context",
      messages: [toolResult(image(big)), toolResult(image(big))],
    }) as { messages: Msg[] };
    expect(isOmitted(result.messages[0]!.content[0])).toBe(true);
    expect(result.messages[1]!.content[0]!.type).toBe("image");

    expect(handler({ type: "context", messages: [toolResult(image(10))] })).toBeUndefined();
  });

  it("is loaded into every isolated resource loader", async () => {
    const root = await mkdtemp(join(tmpdir(), "inline-image-budget-"));
    try {
      const sdk = await loadPiCodingAgentSdk();
      const loader = await createIsolatedResourceLoader({
        DefaultResourceLoader: sdk.DefaultResourceLoader,
        SettingsManager: sdk.SettingsManager,
        cwd: join(root, "workspace"),
        agentDir: join(root, "agent"),
        systemPrompt: "Platform prompt",
        extensionFactories: [],
      });
      const withContext = loader
        .getExtensions()
        .extensions.filter((ext) => ext.handlers.has("context"));
      expect(withContext).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
