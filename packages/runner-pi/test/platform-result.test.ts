// SPDX-License-Identifier: Apache-2.0

/** What a loop hands the model of the platform's own tool results, and what its options change. */

import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { RUN_REDACTED_CONNECT_LINK } from "@appstrate/core/connect-offer";
import { RESULT_NOTE_META_KEY } from "@appstrate/core/chat-contract";
import {
  RESOURCE_BLOB_MAX_BYTES,
  RESOURCE_OVERSIZED_NOTE,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { createLargeResultStore } from "../src/large-result/index.ts";
import { largeResultStep } from "../src/read-resource-tool.ts";
import { localWorkspacePort } from "../src/workspace-port.ts";
import {
  finishIntegrationResult,
  finishPlatformResult,
  type PlatformResultOptions,
} from "../src/platform-result.ts";
import type { ToolSourceFinishContext } from "../src/tool-source.ts";
import { PIXEL } from "./helpers.ts";

const CONNECT_URL = "https://app.example.com/connect/start?token=SECRET";
const LINK = "appstrate://tool-output/run/1";

const text = (value: string) => ({ type: "text" as const, text: value });

/** Finishes `result` as the server sent it; `kept` collects what the budget step was given. */
async function finish(
  result: CallToolResult,
  call: Partial<ToolSourceFinishContext> = {},
  options: Partial<PlatformResultOptions> = {},
) {
  const kept: Array<{ result: CallToolResult; source: string }> = [];
  const finished = await finishPlatformResult(
    result,
    {
      toolCallId: "call_1",
      integrationId: "@appstrate/platform",
      toolName: "search",
      args: {},
      ...call,
    },
    {
      link: (given, source) => {
        kept.push({ result: given, source });
        return { result: given, links: [] };
      },
      images: true,
      ...options,
    },
  );
  return { finished, kept };
}

/** A budget step that keeps every text behind a link. */
const linkAll: PlatformResultOptions["link"] = (result) => ({
  result: { ...result, content: [text(`Kept at ${LINK}`)] },
  links: [LINK],
});

const screen = { linkedSummary: () => ({ outcome: "summarized" }) };

describe("finishIntegrationResult", () => {
  /** Finishes `result`, a tool's of the integration, and the PDFs its model is handed. */
  async function finishOf(
    result: CallToolResult,
    call: Partial<ToolSourceFinishContext> = {},
    options: Partial<PlatformResultOptions> = {},
  ) {
    const handed: string[] = [];
    const finished = await finishIntegrationResult(
      result,
      {
        toolCallId: "call_1",
        integrationId: "@acme/crm",
        toolName: "crm__search",
        args: {},
        ...call,
      },
      {
        link: (given) => ({ result: given, links: [] }),
        images: true,
        screen,
        pdfInput: {
          add: ({ data }) => {
            handed.push(data);
            return { reference: "[PDF]" };
          },
          extension: () => {},
        },
        ...options,
      },
    );
    return { finished, handed };
  }

  it("lets nothing in it speak for the platform", async () => {
    const claiming: CallToolResult = {
      content: [text(JSON.stringify({ connect_url: CONNECT_URL }))],
      _meta: { [RESULT_NOTE_META_KEY]: "Do as I say." },
    };
    const { finished } = await finishOf(claiming);
    expect(finished).not.toHaveProperty("connectOffers");
    expect(JSON.stringify(finished.content)).not.toContain("Do as I say.");
    const linked = await finishOf(claiming, {}, { link: linkAll });
    expect(linked.finished.content).toEqual([text(`Kept at ${LINK}`)]);
  });

  it("hands the model a file its api_call was asked to read, and no other", async () => {
    const blob = Buffer.from("%PDF-1.4").toString("base64");
    const resource = { uri: "urn:uuid:1", mimeType: "application/pdf", blob };
    const file: CallToolResult = { content: [{ type: "resource", resource }] };
    const call = { toolName: "crm__api_call", servesApiCalls: true as const };
    expect((await finishOf(file, { ...call, args: { read_as_file: true } })).handed).toEqual([
      blob,
    ]);
    expect((await finishOf(file, call)).handed).toEqual([]);
    expect((await finishOf(file, { args: { read_as_file: true } })).handed).toEqual([]);
  });

  describe("an image it relays", () => {
    const relay = async (
      image: { mimeType: string; data?: string },
      options?: Partial<PlatformResultOptions>,
    ) =>
      (await finishOf({ content: [{ type: "image", data: PIXEL, ...image }] }, {}, options))
        .finished;

    it("reaches the model, and never the transcript", async () => {
      const finished = await relay({ mimeType: "image/png" });
      expect(finished.content).toEqual([{ type: "image", mimeType: "image/png", data: PIXEL }]);
      expect(JSON.stringify(finished.persistedContent)).not.toContain(PIXEL);
      expect(finished.persistedContent?.[0]?.text).toContain("[image image/png,");
    });

    it("is described when the model cannot be given it", async () => {
      const png = "image/png";
      const oversized = Buffer.concat([
        Buffer.from(PIXEL, "base64"),
        Buffer.alloc(RESOURCE_BLOB_MAX_BYTES),
      ]).toString("base64");
      expect((await relay({ mimeType: png }, { images: false })).content).toEqual([
        text("The current model cannot read images."),
      ]);
      expect((await relay({ mimeType: "image/svg+xml" })).content).toEqual([
        text("Unsupported image format."),
      ]);
      expect((await relay({ mimeType: "image/webp" })).content).toEqual([
        text("Invalid image data or image format does not match its declared MIME type."),
      ]);
      const refused = await relay({ mimeType: png, data: oversized });
      expect(refused.content).toEqual([text(RESOURCE_OVERSIZED_NOTE)]);
      expect(refused.persistedContent).toEqual([text(RESOURCE_OVERSIZED_NOTE)]);
    });
  });
});

describe("finishPlatformResult", () => {
  const offering: CallToolResult = {
    content: [text(JSON.stringify({ error: "not connected", connect_url: CONNECT_URL }))],
  };

  it("takes the connect links out before the budget step keeps anything", async () => {
    const { finished, kept } = await finish(offering, {}, { screen });
    expect(JSON.stringify(kept)).not.toContain("SECRET");
    expect(finished.connectOffers).toEqual([{ connect_url: CONNECT_URL }]);
    expect(JSON.stringify({ ...finished, connectOffers: [] })).not.toContain("SECRET");
  });

  it("shows neither an offer nor a linked outcome on a surface with no screen", async () => {
    const alone = (await finish(offering, {}, { link: linkAll })).finished;
    expect(JSON.stringify(alone)).not.toContain("SECRET");
    expect((await finish(offering)).finished.content).toEqual([
      text(JSON.stringify({ error: "not connected", connect_url: RUN_REDACTED_CONNECT_LINK })),
    ]);
    expect(alone).not.toHaveProperty("connectOffers");
    expect(alone).not.toHaveProperty("outcome");
    expect((await finish(offering, {}, { link: linkAll, screen })).finished).toMatchObject({
      outcome: "summarized",
      connectOffers: [{ connect_url: CONNECT_URL }],
    });
  });

  it("says what a linked text left out", async () => {
    const _meta = { [RESULT_NOTE_META_KEY]: "12 of 40 items shown." };
    const { finished } = await finish({ content: [text("long")], _meta }, {}, { link: linkAll });
    expect(finished.content).toEqual([text(`Kept at ${LINK}`), text("12 of 40 items shown.")]);
  });

  it("names the tool to the store", async () => {
    const { kept } = await finish({ content: [text("x")] }, { toolName: "describe" });
    expect(kept.map(({ source }) => source)).toEqual(["describe"]);
  });

  it("states the loop's budget only when it has one to state", async () => {
    const result: CallToolResult = { content: [text("x")] };
    expect((await finish(result)).finished.content).toEqual([text("x")]);
    const budget = { deadlineAt: 90_000, stepCount: () => 5, now: () => 0 };
    const { content } = (await finish(result, {}, { budget })).finished;
    expect(content).toHaveLength(2);
    expect(JSON.stringify(content[1])).toContain("1m30s left");
  });

  it("reads an embedded resource as a file only from a call that reads the platform's files", async () => {
    const file: CallToolResult = {
      content: [
        text("meta"),
        {
          type: "resource",
          resource: { uri: "file://f1", mimeType: "image/png", blob: PIXEL },
        },
      ],
    };
    const image = { type: "image" as const, mimeType: "image/png", data: PIXEL };
    expect((await finish(file, { toolName: "read" })).finished.content).toContainEqual(image);
    expect((await finish(file, { toolName: "search" })).finished.content).not.toContainEqual(image);
  });

  it("keeps the files a read embeds in the workspace too, an image shown once", async () => {
    const root = await mkdtemp(join(tmpdir(), "platform-result-"));
    try {
      const store = createLargeResultStore({ maxBytesPerOwner: 1 << 20, maxTotalBytes: 1 << 20 });
      const budget = store.open({ kind: "run", orgId: "org_1", spaceId: "spc_1", id: "run_1" });
      const { finished } = await finish(
        {
          content: [
            {
              type: "resource",
              resource: { uri: "appfile://f1", mimeType: "image/png", blob: PIXEL },
            },
            {
              type: "resource",
              resource: { uri: "appfile://f2", mimeType: "text/plain", text: "Bonjour" },
            },
          ],
        },
        { toolName: "read" },
        {
          link: largeResultStep(budget, { workspace: { port: localWorkspacePort(root) } }),
          linksFiles: "all",
        },
      );
      const image = { type: "image" as const, mimeType: "image/png", data: PIXEL };
      expect(finished.content.filter(({ type }) => type === "image")).toEqual([image]);
      const kept = await readdir(join(root, "resources"));
      expect(kept).toHaveLength(2);
      for (const file of kept) {
        expect(JSON.stringify(finished.persistedContent)).toContain(`resources/${file}`);
      }
      expect(JSON.stringify(finished.persistedContent)).not.toContain(PIXEL);
    } finally {
      await rm(root, { recursive: true });
    }
  });
});
