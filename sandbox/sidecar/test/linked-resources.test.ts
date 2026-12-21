// SPDX-License-Identifier: Apache-2.0

/**
 * A result's `resource_link` blocks, read from the runner that returned them: embedded when they
 * fit, else replaced by a text the model can act on, the whole within its bound.
 */

import { describe, expect, it } from "bun:test";
import { wrapClient, type AppstrateMcpClient, type CallToolResult } from "@appstrate/mcp-transport";
import { createInProcessPair } from "@appstrate/mcp-transport/testing";
import { SIDECAR_TOOL_RESULT_MAX_BYTES } from "@appstrate/core/sidecar-types";
import { withLinkedResources } from "../linked-resources.ts";

type Contents = Awaited<ReturnType<AppstrateMcpClient["readResource"]>>["contents"];

const link = (uri: string, extra: object = {}) => ({
  type: "resource_link" as const,
  uri,
  name: uri,
  ...extra,
});

/** A runner's client answering each URI with `read`, and the URIs it was asked. */
function runner(read: (uri: string) => Contents | Promise<Contents>) {
  const asked: string[] = [];
  const client = {
    readResource: async ({ uri }: { uri: string }) => {
      asked.push(uri);
      return { contents: await read(uri) };
    },
  } as Pick<AppstrateMcpClient, "readResource">;
  return { client, asked };
}

const texts = (result: CallToolResult) =>
  result.content.map((block) => (block.type === "text" ? block.text : block.type));

describe("withLinkedResources", () => {
  it("embeds what each link reads as, in place, under the link's type when the server gives none", async () => {
    const { client, asked } = runner((uri) => [
      { uri, text: "one" },
      { uri: `${uri}/2`, blob: "aGVsbG8=", mimeType: "image/png" },
    ]);
    const result = await withLinkedResources(
      {
        content: [
          { type: "text", text: "see" },
          link("records://1", { mimeType: "text/csv", annotations: { audience: ["user"] } }),
          { type: "text", text: "done" },
        ],
        isError: true,
      },
      client,
      {},
    );
    const annotations = { audience: ["user"] };
    expect(result).toEqual({
      content: [
        { type: "text", text: "see" },
        {
          type: "resource",
          resource: { uri: "records://1", text: "one", mimeType: "text/csv" },
          annotations,
        },
        {
          type: "resource",
          resource: { uri: "records://1/2", blob: "aGVsbG8=", mimeType: "image/png" },
          annotations,
        },
        { type: "text", text: "done" },
      ],
      isError: true,
    } as CallToolResult);
    expect(asked).toEqual(["records://1"]);
  });

  it("says why a link was not read: refused, empty, or over what is left", async () => {
    const { client } = runner((uri) => {
      if (uri === "records://refused") throw new Error("access revoked");
      return uri === "records://empty" ? [] : [{ uri, text: "x".repeat(60_000) }];
    });
    const result = await withLinkedResources(
      { content: ["refused", "empty", "big", "big"].map((name) => link(`records://${name}`)) },
      client,
      { maxBytes: 100_000 },
    );
    expect(texts(result)).toEqual([
      "[The resource records://refused this result links to was not read: access revoked]",
      "[The resource records://empty this result links to was not read: it is empty]",
      "resource",
      "[The resource records://big this result links to was not read: with it, the result would weigh over 100000 bytes; ask for less]",
    ]);
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(100_000);
  });

  it("reads no further link of a server that let one time out", async () => {
    const asked: string[] = [];
    const pair = await createInProcessPair([], {
      resources: {
        list: () => [],
        read: (uri) => {
          asked.push(uri);
          return new Promise(() => {});
        },
      },
    });
    const result = await withLinkedResources(
      { content: [link("a://1"), link("a://2"), link("a://3")] },
      wrapClient(pair.client, pair, 50),
      {},
    );
    await pair.close();
    expect(asked).toEqual(["a://1"]);
    expect(texts(result).slice(1)).toEqual(
      ["a://2", "a://3"].map(
        (uri) =>
          `[The resource ${uri} this result links to was not read: its server stopped answering such reads]`,
      ),
    );
  });

  it("stays within its bound whatever the number of links, and counts those left", async () => {
    const { client, asked } = runner((uri) => [{ uri, text: "y".repeat(1_000) }]);
    const links = Array.from({ length: 2_000 }, (_, i) => link(`a://${i}`));
    const result = await withLinkedResources({ content: links }, client, { maxBytes: 300_000 });
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(300_000);
    const left = result.content.filter((block) => block.type === "resource_link").length;
    expect(left).toBe(links.length - asked.length);
    expect(texts(result).at(-1)).toBe(
      `[${left} of the resources this result links to were not read: it already weighs what a result may, 300000 bytes.]`,
    );
  });

  it("ends with its call, and leaves a result without link as it is", async () => {
    const abort = new AbortController();
    const { client } = runner(() => {
      abort.abort(new Error("cancelled"));
      throw new Error("aborted");
    });
    await expect(
      withLinkedResources({ content: [link("a://1")] }, client, { signal: abort.signal }),
    ).rejects.toThrow("cancelled");
    const plain: CallToolResult = { content: [{ type: "text", text: "x" }] };
    expect(await withLinkedResources(plain, client, {})).toBe(plain);
    expect(SIDECAR_TOOL_RESULT_MAX_BYTES).toBe(2 * 1024 * 1024);
  });
});
