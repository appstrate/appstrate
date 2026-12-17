// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the agent-side `api_call` response shaper:
 *   - `responseMode.toFile` writes the body to a workspace path and returns
 *     a `{ kind:"file", path, size, status, sha256 }` descriptor (inline
 *     body and `resource_link` body both).
 *   - without `toFile`, the upstream status is prepended so the LLM sees it.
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
import { apiCallSurface, readUpstreamMeta, shapeApiCallResponse } from "../src/api-call-files.ts";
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

describe("shapeApiCallResponse — no toFile (status surfacing)", () => {
  it("prepends an [api_call status=N] line to the content", async () => {
    const workspace = ws();
    const result = withStatus([{ type: "text", text: "hi" }], 404);
    const out = await shape(result, baseOpts(workspace));
    expect((out.content[0] as { text: string }).text).toBe("[api_call status=404]");
    expect((out.content[1] as { text: string }).text).toBe("hi");
  });

  it("names the scopes the upstream asked for, and renders nothing extra without them", async () => {
    const workspace = ws();
    const asked = {
      content: [],
      _meta: {
        [UPSTREAM_META_KEY]: { status: 403, headers: {}, required_scopes: ["a", "b]=x,c"] },
      },
    };
    const out = await shape(asked, baseOpts(workspace));
    expect((out.content[0] as { text: string }).text).toBe(
      '[api_call status=403 required_scopes="a b]=x,c"]',
    );
    const plain = await shape(withStatus([], 403), baseOpts(workspace));
    expect((plain.content[0] as { text: string }).text).toBe("[api_call status=403]");
  });

  // #876: the sidecar attaches no structuredContent on the inline path, so the
  // body stays the sole payload. Shaping must not invent one either — a
  // structuredContent-preferring client would surface it instead of the body.
  it("emits no structuredContent on the inline path, leaving the body in content", async () => {
    const workspace = ws();
    const result = withStatus([{ type: "text", text: '{"files":[]}' }], 200);
    const out = await shape(result, baseOpts(workspace));
    expect(out.structuredContent).toBeUndefined();
    expect((out.content[1] as { text: string }).text).toBe('{"files":[]}');
  });

  it("leaves the result unchanged when no upstream _meta is present", async () => {
    const workspace = ws();
    const result = { content: [{ type: "text", text: "hi" }] as Block[] };
    const out = await shape(result, baseOpts(workspace));
    expect(out.content).toHaveLength(1);
    expect((out.content[0] as { text: string }).text).toBe("hi");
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
