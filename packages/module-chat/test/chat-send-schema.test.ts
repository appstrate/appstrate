// SPDX-License-Identifier: Apache-2.0

/**
 * `chatSendSchema` file-part validation (superRefine) — a pure, DB-free
 * validation-level check that the chat channel only accepts attachments
 * addressed by an `upload://` or `appfile://` URI, rejecting inline `data:`
 * bytes, arbitrary URLs and the retired `document://` spelling (attachments
 * must flow through the file store).
 */

import { describe, it, expect } from "bun:test";
import type { operations } from "../../../apps/web/src/api/schema.d.ts";
import { chatSendSchema } from "../src/routes.ts";
import { mintSessionId } from "@appstrate/shared-types/chat/session-id";

const SESSION_ID = mintSessionId();

function messageWithFileUrl(url: string) {
  return {
    id: SESSION_ID,
    message: {
      id: "msg_1",
      role: "user",
      parts: [{ type: "file", url, mediaType: "application/pdf", filename: "x.pdf" }],
    },
  } satisfies operations["streamChat"]["requestBody"]["content"]["application/json"];
}

describe("chatSendSchema file-part validation", () => {
  it("accepts an upload:// file part", () => {
    const result = chatSendSchema.safeParse(messageWithFileUrl("upload://upl_abcdefgh"));
    expect(result.success).toBe(true);
  });

  it("accepts an appfile:// file part", () => {
    const result = chatSendSchema.safeParse(messageWithFileUrl("appfile://file_abcdefgh"));
    expect(result.success).toBe(true);
  });

  it("rejects the retired document:// scheme", () => {
    // Kept parseable until the id prefix moved to `file_`. A part persisted
    // before #1177 addresses a `doc_` id, which `parseFileUri` rejects, so
    // accepting the scheme here only moved the same 400 one layer deeper —
    // into `resolveChatAttachment`'s "Malformed file URI".
    const result = chatSendSchema.safeParse(messageWithFileUrl("document://file_abcdefgh"));
    expect(result.success).toBe(false);
    const legacyId = chatSendSchema.safeParse(messageWithFileUrl("document://doc_abcdefgh"));
    expect(legacyId.success).toBe(false);
  });

  it("rejects an inline data: file part", () => {
    const result = chatSendSchema.safeParse(messageWithFileUrl("data:application/pdf;base64,QUJD"));
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["message", "parts", 0, "url"]);
    }
  });

  it("rejects an https:// file part", () => {
    const result = chatSendSchema.safeParse(messageWithFileUrl("https://example.com/x.pdf"));
    expect(result.success).toBe(false);
  });

  it("rejects a file part with a missing url", () => {
    const result = chatSendSchema.safeParse({
      id: SESSION_ID,
      message: {
        id: "msg_1",
        role: "user",
        parts: [{ type: "file", mediaType: "application/pdf" }],
      },
    });
    expect(result.success).toBe(false);
  });

  it("leaves non-file parts untouched", () => {
    const result = chatSendSchema.safeParse({
      id: SESSION_ID,
      message: { id: "msg_1", role: "user", parts: [{ type: "text", text: "hello" }] },
    });
    expect(result.success).toBe(true);
  });
});

describe("chatSendSchema message and conversation", () => {
  const text = { type: "text", text: "salut" };

  it("takes one user message, never a history", () => {
    expect(
      chatSendSchema.safeParse({
        id: SESSION_ID,
        message: { id: "m", role: "user", parts: [text] },
      }).success,
    ).toBe(true);
    expect(
      chatSendSchema.safeParse({
        id: SESSION_ID,
        messages: [{ id: "m", role: "user", parts: [text] }],
      }).success,
    ).toBe(false);
  });

  it.each([["assistant"], ["system"], [undefined]])("refuses a %s message", (role) => {
    expect(
      chatSendSchema.safeParse({ id: SESSION_ID, message: { id: "m", role, parts: [text] } })
        .success,
    ).toBe(false);
  });

  it("takes 200 parts at most", () => {
    const takes = (count: number) =>
      chatSendSchema.safeParse({
        id: SESSION_ID,
        message: { id: "m", role: "user", parts: Array(count).fill(text) },
      }).success;
    expect([takes(200), takes(201)]).toEqual([true, false]);
  });

  it("requires the conversation id", () => {
    expect(
      chatSendSchema.safeParse({ message: { id: "m", role: "user", parts: [text] } }).success,
    ).toBe(false);
  });
});

describe("chatSendSchema body fields", () => {
  const base = {
    id: SESSION_ID,
    message: { id: "msg_1", role: "user", parts: [{ type: "text", text: "salut" }] },
  };

  it("accepts modelId and the snake_case reasoning_level", () => {
    const result = chatSendSchema.safeParse({
      ...base,
      modelId: "preset_1",
      generation: { reasoning_level: "high" },
    });
    expect(result.success).toBe(true);
  });

  it("rejects model_id and reasoningLevel instead of dropping them", () => {
    expect(chatSendSchema.safeParse({ ...base, model_id: "preset_1" }).success).toBe(false);
    expect(
      chatSendSchema.safeParse({ ...base, generation: { reasoningLevel: "high" } }).success,
    ).toBe(false);
  });
});

describe("chatSendSchema of an answer, and of another version of a message", () => {
  const message = { id: "msg_1", role: "user", parts: [{ type: "text", text: "salut" }] };
  const answer = { runId: "run_q", skipped: true };
  const version = { replaces_turn_id: "run_a", head_turn_id: "run_b" };
  const takes = (body: Record<string, unknown>) =>
    chatSendSchema.safeParse({ id: SESSION_ID, ...body }).success;

  it.each([
    ["an answer alone", { answer }],
    ["a message in place of another", { message, ...version }],
    ["an answer in place of another", { answer, ...version }],
    ["the same again", version],
    ["a message on a head", { message, head_turn_id: "run_b" }],
  ])("takes %s", (_, body) => {
    expect(takes(body)).toBe(true);
  });

  it.each([
    ["nothing to send", {}],
    ["a head alone", { head_turn_id: "run_b" }],
    ["both a message and an answer", { message, answer }],
    ["a replacement without the head it is seen from", { message, replaces_turn_id: "run_a" }],
    ["an answer that says nothing", { answer: { runId: "run_q" } }],
    ["an answer of an unknown shape", { answer: { ...answer, note: "x" } }],
  ])("refuses %s", (_, body) => {
    expect(takes(body)).toBe(false);
  });

  it("keeps what a person wrote storable", () => {
    const parsed = chatSendSchema.parse({
      id: SESSION_ID,
      answer: { runId: "run_q", answers: [{ text: "a\u0000b" }] },
    });
    expect(JSON.stringify(parsed.answer)).not.toContain("\\u0000");
  });
});

describe("chatSendSchema user message metadata", () => {
  const withMetadata = (metadata: unknown) => ({
    id: SESSION_ID,
    message: { id: "msg_1", role: "user", parts: [{ type: "text", text: "go" }], metadata },
  });

  it("accepts a resume, and a message with no appstrate metadata", () => {
    expect(
      chatSendSchema.safeParse(
        withMetadata({
          appstrate: { resume: { packageId: "@a/b", name: "B", icon: "logos:gmail" } },
        }),
      ).success,
    ).toBe(true);
    expect(chatSendSchema.safeParse(withMetadata({})).success).toBe(true);
  });

  it.each([
    ["a turn stamp", { turn: { stepCount: 1, maxSteps: 2, maxStepsReached: false } }],
    ["a resume carrying an unknown field", { resume: { packageId: "@a/b", extra: 1 } }],
    ["a resume with an empty package id", { resume: { packageId: "" } }],
    ["an unknown field beside the resume", { resume: { packageId: "@a/b" }, other: true }],
    ["a value that is no object", "resume"],
    ["a resume package id past its bound", { resume: { packageId: `@a/${"b".repeat(253)}` } }],
    ["a resume name past its bound", { resume: { name: "n".repeat(201) } }],
    ["a resume icon past its bound", { resume: { icon: `https://a.test/${"i".repeat(2048)}` } }],
    ["a resume icon no surface can draw", { resume: { icon: "not an icon" } }],
  ])("refuses %s as a user message's appstrate metadata", (_, appstrate) => {
    expect(chatSendSchema.safeParse(withMetadata({ appstrate })).success).toBe(false);
  });
});

describe("chatSendSchema conversation id", () => {
  const send = (id: string) =>
    chatSendSchema.safeParse({
      id,
      message: { id: "m", role: "user", parts: [{ type: "text", text: "hi" }] },
    }).success;

  it("takes the shape a conversation id is minted in", () => {
    expect(send(mintSessionId())).toBe(true);
  });

  it.each([
    ["an id past the realtime payload's room", `chs_${"a".repeat(9_000)}`],
    ["an id minted nowhere", "chs_1"],
    ["uppercase hex", `chs_${"A".repeat(32)}`],
    ["another prefix", `trn_${"a".repeat(32)}`],
    ["an empty id", ""],
  ])("refuses %s", (_, id) => {
    expect(send(id)).toBe(false);
  });
});
