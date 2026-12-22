// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the agent-side `api_call` response shaper:
 *   - `responseMode.toFile` writes the body to a workspace path and returns
 *     a `{ kind:"file", path, size, status, sha256 }` descriptor (inline
 *     body and `resource_link` body both).
 *   - `withApiCallStatusLine` leads the content with the upstream status, so the LLM sees it.
 *   - `readUpstreamMeta` re-applies the header allowlist to what the wire carries.
 */

import { afterEach, describe, it, expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UPSTREAM_META_KEY } from "@appstrate/mcp-transport";
import type { CallToolResult } from "@appstrate/mcp-transport";
import {
  apiCallSurface,
  readUpstreamMeta,
  shapeApiCallResponse,
  withApiCallStatusLine,
} from "../src/api-call-files.ts";
import { localWorkspacePort } from "../src/workspace-port.ts";

/** The shaper over a structural result: the fixtures below carry only the fields it reads. */
const shape = (result: unknown, opts: Parameters<typeof shapeApiCallResponse>[1]) =>
  shapeApiCallResponse(result as CallToolResult, opts);
const ws = () => mkdtempSync(join(tmpdir(), "apicall-resp-"));
const noop = () => {};
const baseOpts = (workspace: string, toFile?: string) => ({
  workspace: localWorkspacePort(workspace),
  ...(toFile ? { toFile } : {}),
  toolCallId: "tc",
  runId: "run",
  emit: noop,
  readResource: async (uri: string) => ({ contents: [{ uri, text: "" }] }),
});

type Block = { type: string; text?: string; uri?: string };
const withStatus = (content: Block[], status: number) => ({
  content,
  _meta: { [UPSTREAM_META_KEY]: { status, headers: {} } },
});

describe("shapeApiCallResponse — responseMode.toFile", () => {
  it("writes an inline text body to the path and returns a file descriptor", async () => {
    const workspace = ws();
    const result = withStatus([{ type: "text", text: '{"a":1}' }], 200);
    const out = await shape(result, baseOpts(workspace, "out.json"));
    const descriptor = JSON.parse((out.content[0] as { text: string }).text);
    expect(descriptor.kind).toBe("file");
    expect(descriptor.path).toBe("out.json");
    expect(descriptor.size).toBe(7);
    expect(descriptor.status).toBe(200);
    expect(descriptor.sha256).toBeUndefined();
    expect(readFileSync(join(workspace, "out.json"), "utf8")).toBe('{"a":1}');
  });

  it("emits the descriptor as structuredContent alongside the JSON text fallback", async () => {
    const workspace = ws();
    const result = withStatus([{ type: "text", text: '{"a":1}' }], 200);
    const out = await shape(result, baseOpts(workspace, "out.json"));
    // Same payload twice per the MCP spec recommendation: machine-readable
    // structuredContent (matches the tool's outputSchema) + text fallback.
    expect(out.structuredContent).toEqual({
      kind: "file",
      path: "out.json",
      size: 7,
      status: 200,
    });
    expect(JSON.parse((out.content[0] as { text: string }).text)).toEqual(out.structuredContent);
  });

  it("resolves a resource_link body via readResource before writing", async () => {
    const workspace = ws();
    const result = withStatus([{ type: "resource_link", uri: "appstrate://blob/1" }], 200);
    const opts = {
      ...baseOpts(workspace, "t.json"),
      readResource: async (uri: string) => ({ contents: [{ uri, text: "BIGTRANSCRIPT" }] }),
    };
    await shape(result, opts);
    expect(readFileSync(join(workspace, "t.json"), "utf8")).toBe("BIGTRANSCRIPT");
  });

  // No byte sequence of a text: 0xff and 0x80 do not survive a UTF-8 round trip.
  const binary = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x80, 0x0a]);
  const blob = binary.toBase64();
  for (const [what, block] of [
    [
      "an embedded resource",
      { type: "resource", resource: { uri: "api-call://x/response", blob } },
    ],
    ["an image", { type: "image", data: blob, mimeType: "image/png" }],
    ["a linked blob", { type: "resource_link", uri: "appstrate://blob/1" }],
  ] as const) {
    it(`writes a binary body carried by ${what} byte for byte`, async () => {
      const workspace = ws();
      const out = await shape(withStatus([block as Block], 200), {
        ...baseOpts(workspace, "out.bin"),
        readResource: async (uri: string) => ({ contents: [{ uri, blob }] }),
      });
      expect(out.structuredContent).toMatchObject({ size: binary.byteLength, status: 200 });
      expect(new Uint8Array(readFileSync(join(workspace, "out.bin")))).toEqual(binary);
    });
  }

  it("refuses a block that holds no bytes, and writes no file", async () => {
    const workspace = ws();
    const block = { type: "resource", resource: { uri: "api-call://x/response" } };
    const result = withStatus([block], 200);
    await expect(shape(result, baseOpts(workspace, "out.bin"))).rejects.toThrow("holds no bytes");
    expect(existsSync(join(workspace, "out.bin"))).toBe(false);
  });

  it("carries the upstream status (incl. errors) into the descriptor + preserves isError", async () => {
    const workspace = ws();
    const result = { ...withStatus([{ type: "text", text: "not found" }], 404), isError: true };
    const out = await shape(result, baseOpts(workspace, "e.json"));
    const descriptor = JSON.parse((out.content[0] as { text: string }).text);
    expect(descriptor.status).toBe(404);
    expect(descriptor.code).toBeUndefined();
    expect(out.isError).toBe(true);
  });
});

describe("shapeApiCallResponse — toFile under a symlinked workspace root", () => {
  // macOS process-mode runs: TMPDIR `/var/…` is a symlink to `/private/var/…`.
  const linkedWorkspace = () => {
    const base = ws();
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    return { base, workspace: join(base, "link") };
  };

  it("writes a plain relative path", async () => {
    const { base, workspace } = linkedWorkspace();
    const result = withStatus([{ type: "text", text: "<kml/>" }], 200);
    const out = await shape(result, baseOpts(workspace, "garmin/last.kml"));
    expect(out.isError).toBeUndefined();
    expect(readFileSync(join(base, "real", "garmin", "last.kml"), "utf8")).toBe("<kml/>");
  });

  // `/tmp` is an allowed root for resolveSafePath on every OS, so only writeBodyConfined's
  // Floor 1 can refuse here (a tmpdir `outside` is refused earlier on macOS).
  let outside: string | undefined;
  afterEach(() => {
    if (outside) rmSync(outside, { recursive: true, force: true });
    outside = undefined;
  });

  it("still refuses a symlinked subdirectory that points outside", async () => {
    const { workspace, base } = linkedWorkspace();
    const dir = (outside = mkdtempSync("/tmp/apicall-outside-"));
    symlinkSync(dir, join(base, "real", "out"));
    const result = withStatus([{ type: "text", text: "x" }], 200);
    await expect(shape(result, baseOpts(workspace, "out/f.txt"))).rejects.toThrow(
      /target directory is outside the workspace/,
    );
    expect(() => readFileSync(join(dir, "f.txt"))).toThrow();
  });

  it("refuses before creating any directory outside the workspace", async () => {
    const { workspace, base } = linkedWorkspace();
    const dir = (outside = mkdtempSync("/tmp/apicall-outside-"));
    symlinkSync(dir, join(base, "real", "out"));
    const result = withStatus([{ type: "text", text: "x" }], 200);
    await expect(shape(result, baseOpts(workspace, "out/sub/deeper/f.txt"))).rejects.toThrow(
      /target directory is outside the workspace/,
    );
    expect(existsSync(join(dir, "sub"))).toBe(false);
  });

  it("refuses an absolute path in the other allowed root and creates nothing", async () => {
    const { workspace } = linkedWorkspace();
    const dir = (outside = join("/tmp", `apicall-abs-${crypto.randomUUID()}`));
    const result = withStatus([{ type: "text", text: "x" }], 200);
    await expect(shape(result, baseOpts(workspace, join(dir, "y.txt")))).rejects.toThrow(
      /target directory is outside the workspace/,
    );
    expect(existsSync(dir)).toBe(false);
  });

  it("creates a deep new path under the linked root", async () => {
    const { base, workspace } = linkedWorkspace();
    const result = withStatus([{ type: "text", text: "deep" }], 200);
    const out = await shape(result, baseOpts(workspace, "a/b/c/f.txt"));
    expect(out.isError).toBeUndefined();
    expect(readFileSync(join(base, "real", "a", "b", "c", "f.txt"), "utf8")).toBe("deep");
  });
});

describe("withApiCallStatusLine", () => {
  const texts = (content: Block[], status: number, upstream: Record<string, unknown> = {}) =>
    withApiCallStatusLine({
      content,
      _meta: { [UPSTREAM_META_KEY]: { status, headers: {}, ...upstream } },
    } as CallToolResult).content.map((block) => (block as { text: string }).text);
  const body = (text: string): Block[] => [{ type: "text", text }];

  it("leads the body, whatever the status", () => {
    expect(texts(body('{"files":[]}'), 200)).toEqual(["[api_call status=200]", '{"files":[]}']);
    expect(texts(body("hi"), 404)).toEqual(["[api_call status=404]", "hi"]);
  });

  it("stands for an empty body, whatever the status", () => {
    expect(texts(body(""), 204)).toEqual(["[api_call status=204]"]);
    expect(texts(body(""), 404)).toEqual(["[api_call status=404]"]);
    expect(texts([], 200)).toEqual(["[api_call status=200]"]);
  });

  // #876: a client could surface structuredContent instead of the body.
  it("adds no structuredContent, and returns another tool's result as it is", () => {
    const ok = withStatus(body('{"files":[]}'), 200) as CallToolResult;
    expect(withApiCallStatusLine(ok).structuredContent).toBeUndefined();
    const other = { content: body("") } as CallToolResult;
    expect(withApiCallStatusLine(other)).toBe(other);
  });

  it("names the scopes the upstream asked for", () => {
    expect(texts([], 403, { required_scopes: ["a", "b]=x,c"] })).toEqual([
      '[api_call status=403 required_scopes="a b]=x,c"]',
    ]);
  });

  it("gives the `Location` of a 3xx only", () => {
    const headers = { location: "https://blob.example.com/x?sig=a" };
    expect(texts([], 302, { headers })).toEqual([
      '[api_call status=302 location="https://blob.example.com/x?sig=a"]',
    ]);
    expect(texts([], 201, { headers })).toEqual(["[api_call status=201]"]);
  });
});

describe("readUpstreamMeta — the parser's own allowlist", () => {
  const onWire = (payload: unknown) =>
    ({ content: [], _meta: { [UPSTREAM_META_KEY]: payload } }) as unknown as CallToolResult;

  it("drops a credential-bearing header the producer let through, in any case", () => {
    const parsed = readUpstreamMeta(
      onWire({
        status: 200,
        headers: {
          Location: "https://api.example.com/x",
          etag: '"v1"',
          "Set-Cookie": "session=leaked",
          AUTHORIZATION: "Bearer leaked",
          "www-authenticate": "Bearer",
          cookie: "csrf=leaked",
          "proxy-authorization": "Basic leaked",
        },
      }),
    );
    expect(parsed.status).toBe(200);
    expect(parsed.headers).toEqual({ location: "https://api.example.com/x", etag: '"v1"' });
  });

  it("keeps required_scopes, and drops a non-array without throwing", () => {
    const scopes = (required_scopes: unknown) =>
      readUpstreamMeta(onWire({ status: 403, headers: {}, required_scopes })).required_scopes;
    expect(scopes(["a", "b"])).toEqual(["a", "b"]);
    expect(scopes("a")).toBeUndefined();
  });

  it("throws on a result that carries no upstream payload", () => {
    expect(() => readUpstreamMeta({ content: [] } as unknown as CallToolResult)).toThrow();
    expect(() =>
      readUpstreamMeta({ content: [], _meta: {} } as unknown as CallToolResult),
    ).toThrow();
  });
});

describe("apiCallSurface — a workspace run's arguments", () => {
  it("reads each multipart file part from the workspace, and keeps text fields as they are", async () => {
    const root = ws();
    writeFileSync(join(root, "report.csv"), "a,b\n");
    const planned = await apiCallSurface(localWorkspacePort(root)).plan({
      method: "POST",
      target: "https://x.example/upload",
      body: {
        multipart: [
          { name: "title", value: "hello" },
          { name: "file", fromFile: "report.csv", contentType: "text/csv" },
        ],
      },
    });
    expect(planned).toEqual({
      args: {
        method: "POST",
        target: "https://x.example/upload",
        body: {
          multipart: [
            { name: "title", value: "hello" },
            {
              name: "file",
              contentType: "text/csv",
              fromBytes: Buffer.from("a,b\n").toString("base64"),
              encoding: "base64",
              filename: "report.csv",
            },
          ],
        },
      },
    });
  });

  it("refuses a response mode it does not announce instead of dropping it", async () => {
    const planned = await apiCallSurface(localWorkspacePort(ws())).plan({
      method: "GET",
      target: "https://x.example/a",
      responseMode: { maxInlineBytes: 600_000 },
    });
    expect(planned).toEqual({ error: expect.stringContaining("Invalid api_call arguments") });
  });
});
