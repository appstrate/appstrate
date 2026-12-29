// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  embedResultFile,
  findInvalidFilesMeta,
  resultFileTools,
  type ResultFilePaths,
} from "../src/mcp-result-file.ts";

const PATHS: ResultFilePaths = { data: "$.content", mime_type: "$.mimeType", name: "$.title" };
const base64 = (bytes: Uint8Array | string) => Buffer.from(bytes as string).toString("base64");
const answer = (value: unknown) => ({
  content: [{ type: "text", text: JSON.stringify(value) }] as Array<Record<string, unknown>> &
    Array<{ type: string }>,
});
/** The embedded resource of `result`, and the bytes a reader writes of it. */
const fileOf = (result: { content: Array<{ type: string }> }) => {
  const [resource, ...others] = result.content.flatMap((block) =>
    block.type === "resource"
      ? [(block as unknown as { resource: { uri: string; text?: string; blob?: string } }).resource]
      : [],
  );
  expect(others).toEqual([]);
  return {
    ...resource!,
    bytes:
      resource!.text === undefined
        ? Buffer.from(resource!.blob!, "base64")
        : Buffer.from(resource!.text),
  };
};

describe("embedResultFile", () => {
  it("gives a binary file as a blob, the answer keeping the rest", () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const result = embedResultFile(
      answer({ content: base64(bytes), id: "f1", mimeType: "image/png", title: "Été 1/2.png" }),
      PATHS,
    );
    expect(result.content[0]).toEqual({
      type: "text",
      text: JSON.stringify({ id: "f1", mimeType: "image/png", title: "Été 1/2.png" }),
    });
    const file = fileOf(result);
    expect(file).toMatchObject({
      uri: "tool-result:///%C3%89t%C3%A9%201%2F2.png",
      mimeType: "image/png",
      blob: base64(bytes),
    });
  });

  it("names a file whose name holds an unpaired surrogate", () => {
    const file = fileOf(embedResultFile(answer({ content: "AQ==", title: "a\ud83d.bin" }), PATHS));
    expect(file.uri).toBe("tool-result:///a%EF%BF%BD.bin");
  });

  it("gives a UTF-8 text as text, its byte order mark kept", () => {
    const csv = "\uFEFFnom,été\n";
    const file = fileOf(
      embedResultFile(answer({ content: base64(csv), mimeType: "text/csv; charset=utf-8" }), PATHS),
    );
    expect(file.text).toBe(csv);
    expect(file.bytes).toEqual(Buffer.from(csv));
    expect(file.uri).toBe("tool-result:///file");
  });

  it("keeps the bytes of a text that is not UTF-8", () => {
    const latin1 = Buffer.from("été", "latin1");
    const file = fileOf(
      embedResultFile(answer({ content: base64(latin1), mimeType: "text/csv" }), PATHS),
    );
    expect(file.text).toBeUndefined();
    expect(file.bytes).toEqual(latin1);
  });

  it("takes the URL-safe alphabet, broken lines, no padding, and an empty file", () => {
    const bytes = Buffer.from([0xfb, 0xff, 0xfe, 0x01]);
    for (const data of ["-__-AQ", "+//+\r\nAQ=="]) {
      expect(fileOf(embedResultFile(answer({ content: data }), PATHS)).bytes).toEqual(bytes);
    }
    expect(fileOf(embedResultFile(answer({ content: "" }), PATHS)).bytes).toHaveLength(0);
  });

  it("takes the base64 out of the structured answer and its text mirror, one file for both", () => {
    const value = { file: { data: base64("%PDF"), name: "a.pdf" }, ok: true };
    const paths = { data: "$.file.data", name: "$.file.name" };
    const rest = { file: { name: "a.pdf" }, ok: true };
    const both = embedResultFile({ ...answer(value), structuredContent: value }, paths);
    const none: { type: string }[] = [];
    const alone = embedResultFile({ content: none, structuredContent: value }, paths);
    for (const result of [both, alone]) {
      expect(result.structuredContent as unknown).toEqual(rest);
      expect(result.content[0] as unknown).toEqual({ type: "text", text: JSON.stringify(rest) });
      expect(fileOf(result).bytes.toString()).toBe("%PDF");
    }
  });

  it("gives the model no file of a block kept from it", () => {
    const hidden = { ...answer({ content: base64("secret") }).content[0]!, type: "text" };
    const result = { content: [{ ...hidden, annotations: { audience: ["user"] } }] };
    expect(embedResultFile(result, PATHS)).toBe(result);
  });

  it("leaves as it is a failure, an answer without the field, and a field that is not base64", () => {
    const failed = { ...answer({ content: base64("x") }), isError: true };
    const others = [
      failed,
      answer({ id: "f1" }),
      answer({ content: "Not a file: see the link" }),
      answer({ content: "abcde" }),
      { content: [{ type: "text", text: "plain" }] },
      { content: [] },
    ];
    for (const result of others) expect(embedResultFile(result, PATHS)).toBe(result);
  });
});

describe("the declaration of a tool's file", () => {
  const manifest = (files: unknown, over: Record<string, unknown> = {}) => ({
    source: { kind: "remote", remote: { url: "https://mcp.example.test/mcp" } },
    tools_policy: { get: {} },
    _meta: { "dev.appstrate/files": files },
    ...over,
  });
  const tool = (result: unknown, name = "get") => ({ tools: { [name]: { result } } });
  const refusals = (value: unknown) => findInvalidFilesMeta(value).map(({ path }) => path.slice(2));

  it("reads the paths of each tool, and the write rule accepts them", () => {
    expect(resultFileTools(manifest(tool(PATHS)))).toEqual({ get: PATHS });
    expect(refusals(manifest(tool(PATHS)))).toEqual([]);
    expect(refusals(manifest(tool(PATHS), { tools_policy: undefined }))).toEqual([]);
    expect(refusals({})).toEqual([]);
    expect(resultFileTools({})).toBeUndefined();
  });

  it("refuses at write what a run would read as no declaration", () => {
    const cases: [unknown, string[]][] = [
      [tool({ mime_type: "$.type" }), ["tools", "get", "result", "data"]],
      [tool({ data: "/content" }), ["tools", "get", "result", "data"]],
      [tool({ data: "$" }), ["tools", "get", "result", "data"]],
      [tool({ data: "$.files[0]" }), ["tools", "get", "result", "data"]],
      [tool({ data: "$.content", name: "title" }), ["tools", "get", "result", "name"]],
      [tool({ data: "$.content", mimeType: "$.type" }), ["tools", "get", "result"]],
    ];
    for (const [files, path] of cases) {
      expect(refusals(manifest(files))).toEqual([path]);
      expect(resultFileTools(manifest(files))).toBeUndefined();
    }
  });

  it("refuses a source no run reads it for, and a tool the integration does not expose", () => {
    expect(refusals(manifest(tool(PATHS), { source: { kind: "local" } }))).toEqual([[]]);
    expect(refusals(manifest(tool(PATHS, "got")))).toEqual([["tools", "got"]]);
  });
});
