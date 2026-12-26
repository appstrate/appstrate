// SPDX-License-Identifier: Apache-2.0

/**
 * What a conversation adds to the shared rebuild of a transcript (`runner-pi`'s
 * `transcript-history`): the model that wrote each message, the notices of the runs it launched,
 * what the model is told of an attached image it is not sent.
 */

import { describe, it, expect } from "bun:test";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import { RESOURCE_BLOB_MAX_BYTES } from "@appstrate/mcp-transport";
import type { HistoryModel } from "@appstrate/runner-pi";
import { userModelText } from "../../../../src/services/chat-messages/history.ts";
import { writtenBy } from "../../../../src/services/run-launcher/run-history.ts";
import { buildConversationHistory } from "./conversation-history.ts";

const MODEL: HistoryModel = {
  api: "anthropic-messages",
  provider: "anthropic",
  model: "claude-test",
};

const OPTIONS = {
  estimateTokens: () => 10,
  baseTokens: 0,
  userText: { fileDelivery: { image: false, pdf: false }, sent: new Map() },
};

const user = (id: string, text: string): TranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "user",
  parts: [{ type: "text", content: text }],
});

/** The step closing a turn, naming the preset it ran on. */
const turnEnd = (id: string, presetId: string): TranscriptEntry =>
  ({
    id,
    turn_id: "trn_1",
    kind: "step",
    type: "turn_end",
    level: "info",
    data: { finish_reason: "stop", model_id: presetId },
  }) as TranscriptEntry;

describe("buildConversationHistory", () => {
  it("hands a run's notice to the model as its own earlier message, and no other `turn_end`", () => {
    const notice: TranscriptEntry = {
      id: "4",
      turn_id: "run_notice_run_1",
      kind: "step",
      type: "turn_end",
      level: "info",
      data: {
        finish_reason: "stop",
        run_notice: {
          runId: "run_1",
          spaceId: "spc_1",
          packageId: null,
          status: "success",
          files: [{ id: "file_report001", name: "report.html", size: 12 }],
        },
      },
    };
    const { history, origins } = buildConversationHistory(
      [user("1", "go"), turnEnd("3", "preset-a"), notice],
      MODEL,
      OPTIONS,
    );
    expect(origins).toEqual(["1", "4"]);
    expect(history[1]).toMatchObject({ role: "assistant", stopReason: "stop" });
    expect(JSON.stringify(history[1])).toContain("appfile://file_report001");
  });

  const assistant = (id: string, content: string, model: string): TranscriptEntry => ({
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    model,
    finish_reason: "stop",
    parts: [{ type: "text", content }],
  });

  describe("which model wrote a message", () => {
    /** A proxied turn: the session addresses the platform's model entry, the entries name the upstream model. */
    const PROXY: HistoryModel = {
      api: "openai-responses",
      provider: "openai",
      model: "preset-1",
    };
    const RUNNING = {
      aliased: false,
      aliasId: "preset-1",
      modelId: "gpt-5",
      credentialId: "cred-1",
    };
    /** The model now running, after the turn `trn_1` the preset `modelId` served. */
    const after = (modelId: string, modelCredentialId = "cred-1", running = RUNNING) => ({
      ...OPTIONS,
      byRunningModel: writtenBy(running, [{ runId: "trn_1", modelId, modelCredentialId }]),
    });
    /** One turn: its message recorded under `model`, closed on `presetId` (none: never closed). */
    const written = (model: string, presetId?: string) => [
      user("1", "go"),
      assistant("2", "Salut", model),
      ...(presetId ? [turnEnd("3", presetId)] : []),
    ];
    const modelOf = (history: unknown[]) => (history[1] as { model: string }).model;

    it("hands a message the running preset wrote back as the session's own model", () => {
      const { history } = buildConversationHistory(
        written("gpt-5", "preset-1"),
        PROXY,
        after("preset-1"),
      );
      expect(modelOf(history)).toBe("preset-1");
    });

    it("keeps another model's own name, whose reasoning Pi then drops", () => {
      const { history } = buildConversationHistory(
        written("gpt-4o", "preset-0"),
        PROXY,
        after("preset-0"),
      );
      expect(modelOf(history)).toBe("gpt-4o");
    });

    it("reads the same model behind another preset as another model: its key cannot read the reasoning", () => {
      const { history } = buildConversationHistory(
        written("gpt-5", "preset-byok"),
        PROXY,
        after("preset-byok"),
      );
      expect(modelOf(history)).not.toBe("preset-1");
    });

    it("reads the same preset on another connection as another model", () => {
      const { history } = buildConversationHistory(
        written("gpt-5", "preset-1"),
        PROXY,
        after("preset-1", "cred-0"),
      );
      expect(modelOf(history)).not.toBe("preset-1");
    });

    it("gives back the reasoning of a message cut before its turn was closed", () => {
      const [asked, answer] = written("gpt-5");
      const reasoned = {
        ...answer,
        parts: [
          { type: "reasoning", content: "pensée", signature: "sig" },
          { type: "text", content: "Salut" },
        ],
      } as TranscriptEntry;
      const { history } = buildConversationHistory([asked!, reasoned], PROXY, after("preset-1"));
      expect(modelOf(history)).toBe("preset-1");
      expect(history[1]).toMatchObject({
        content: [
          { type: "thinking", thinking: "pensée", thinkingSignature: "sig" },
          { type: "text", text: "Salut" },
        ],
      });
    });

    it("reads a message of a turn no run names as another model's", () => {
      const { history } = buildConversationHistory(
        [
          ...written("gpt-5").map((entry) => ({ ...entry, turn_id: "trn_0" })),
          user("3", "encore"),
          assistant("4", "Re", "gpt-5"),
          turnEnd("5", "preset-1"),
        ],
        PROXY,
        after("preset-1"),
      );
      expect(modelOf(history)).not.toBe("preset-1");
      expect((history[3] as { model: string }).model).toBe("preset-1");
    });

    it("hands back the messages of a preset whose id is its model's id", () => {
      const direct: HistoryModel = { ...PROXY, model: "gpt-5" };
      const running = { ...RUNNING, aliasId: "gpt-5" };
      const { history } = buildConversationHistory(
        written("gpt-5", "gpt-5"),
        direct,
        after("gpt-5", "cred-1", running),
      );
      expect(modelOf(history)).toBe("gpt-5");
      // The same name under another preset collides with the session's: it is renamed away.
      const other = buildConversationHistory(
        written("gpt-5", "preset-byok"),
        direct,
        after("preset-byok", "cred-1", running),
      );
      expect(modelOf(other.history)).not.toBe("gpt-5");
    });

    it("reads an alias's messages as an unknown model: its backing may have been repointed", () => {
      const { history } = buildConversationHistory(
        written("preset-1", "preset-1"),
        PROXY,
        after("preset-1", "cred-1", { ...RUNNING, aliased: true, modelId: "preset-1" }),
      );
      expect(modelOf(history)).not.toBe("preset-1");
    });

    it("reads a message that names no model as an unknown one", () => {
      const { history } = buildConversationHistory(
        [
          user("1", "go"),
          {
            id: "2",
            turn_id: "trn_1",
            kind: "message",
            role: "assistant",
            finish_reason: "stop",
            parts: [{ type: "text", content: "Salut" }],
          },
          turnEnd("3", "preset-1"),
        ],
        PROXY,
        after("preset-1"),
      );
      expect(modelOf(history)).not.toBe("preset-1");
    });
  });
});

describe("an attached image", () => {
  const URI = "appfile://file_chart";
  const READABLE =
    " — not in this request, which holds only the latest images: your earlier answers about it stand. To see it, call `read` with this URI]";
  const NEVER_SENT =
    " — never sent to you: too large or an unsupported format. Say so rather than guess its content]";
  const TEXT_ONLY =
    " — only a model that views images can read it, and you now run as one that cannot. What your earlier answers say of it was read from the image and stands: repeat it as such. For the rest, say you cannot view it rather than guess]";

  const line = (
    file: { mime_type?: string; size?: number },
    { image = true, sent = false } = {},
  ): string =>
    userModelText(
      { id: "1", parts: [{ type: "file", uri: URI, mime_type: "image/png", ...file }] },
      {
        fileDelivery: { image, pdf: false },
        sent: new Map(
          sent
            ? [["1", new Map([[URI, { type: "image", data: "AQID", mimeType: "image/png" }]])]]
            : [],
        ),
      },
    ).join();

  it("has no note while its pixels are in the request", () => {
    expect(line({ size: 1024 }, { sent: true })).toEndWith("image/png, 1.0 KB]");
  });

  it("keeps the model's earlier answers and names `read` once it is no longer sent", () => {
    for (const mime_type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      expect(line({ mime_type, size: RESOURCE_BLOB_MAX_BYTES })).toEndWith(READABLE);
    }
  });

  it("sends to `read` for an image of unknown size, which answers for it", () => {
    expect(line({})).toEndWith(READABLE);
  });

  it("was never sent over the size a request or `read` carries", () => {
    expect(line({ size: RESOURCE_BLOB_MAX_BYTES + 1 })).toEndWith(NEVER_SENT);
  });

  it("was never sent in a format no model is sent", () => {
    for (const mime_type of ["image/heic", "image/tiff", "image/svg+xml"]) {
      expect(line({ mime_type, size: 1024 })).toEndWith(NEVER_SENT);
    }
  });

  it("keeps the earlier answers for a model that takes no image, whatever the image", () => {
    for (const size of [1024, RESOURCE_BLOB_MAX_BYTES + 1]) {
      expect(line({ size }, { image: false })).toEndWith(TEXT_ONLY);
    }
  });
});
