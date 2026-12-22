// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the workspace side of an `api_call` result:
 *   - `saveApiCallResponse` writes the upstream bytes to a workspace path and returns
 *     a `{ kind:"file", path, size, status }` descriptor.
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
import type { CallToolResult, UpstreamMeta } from "@appstrate/mcp-transport";
import {
  apiCallSurface,
  readUpstreamMeta,
  saveApiCallResponse,
  withApiCallStatusLine,
} from "../src/api-call-files.ts";
import { localWorkspacePort } from "../src/workspace-port.ts";

const ws = () => mkdtempSync(join(tmpdir(), "apicall-resp-"));
const save = (
  body: string | Uint8Array,
  workspace: string,
  toFile: string,
  upstream: Partial<UpstreamMeta> = {},
) =>
  saveApiCallResponse(
    typeof body === "string" ? new TextEncoder().encode(body) : body,
    { status: 200, headers: {}, ...upstream },
    { workspace: localWorkspacePort(workspace), toFile },
  );

type Block = { type: string; text?: string; uri?: string };
const withStatus = (content: Block[], status: number) => ({
  content,
  _meta: { [UPSTREAM_META_KEY]: { status, headers: {} } },
});

describe("saveApiCallResponse", () => {
  it("writes the bytes as they are and describes the file twice: structured, and as JSON text", async () => {
    const workspace = ws();
    // Not UTF-8: decoding it would lose bytes.
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const out = await save(bytes, workspace, "out.bin");
    expect(out.structuredContent).toEqual({
      kind: "file",
      path: "out.bin",
      size: 256,
      status: 200,
    });
    expect(JSON.parse((out.content[0] as { text: string }).text)).toEqual(out.structuredContent);
    expect(new Uint8Array(readFileSync(join(workspace, "out.bin")))).toEqual(bytes);
  });

  it("carries an error status, and says when the body was cut", async () => {
    const out = await save("not fou", ws(), "e.txt", { status: 404, truncated: true });
    expect(out.structuredContent).toEqual({
      kind: "file",
      path: "e.txt",
      size: 7,
      status: 404,
      truncated: true,
    });
  });
});

describe("saveApiCallResponse — under a symlinked workspace root", () => {
  // macOS process-mode runs: TMPDIR `/var/…` is a symlink to `/private/var/…`.
  const linkedWorkspace = () => {
    const base = ws();
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    return { base, workspace: join(base, "link") };
  };

  it("writes a plain relative path", async () => {
    const { base, workspace } = linkedWorkspace();
    const out = await save("<kml/>", workspace, "garmin/last.kml");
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
    await expect(save("x", workspace, "out/f.txt")).rejects.toThrow(
      /target directory is outside the workspace/,
    );
    expect(() => readFileSync(join(dir, "f.txt"))).toThrow();
  });

  it("refuses before creating any directory outside the workspace", async () => {
    const { workspace, base } = linkedWorkspace();
    const dir = (outside = mkdtempSync("/tmp/apicall-outside-"));
    symlinkSync(dir, join(base, "real", "out"));
    await expect(save("x", workspace, "out/sub/deeper/f.txt")).rejects.toThrow(
      /target directory is outside the workspace/,
    );
    expect(existsSync(join(dir, "sub"))).toBe(false);
  });

  it("refuses an absolute path in the other allowed root and creates nothing", async () => {
    const { workspace } = linkedWorkspace();
    const dir = (outside = join("/tmp", `apicall-abs-${crypto.randomUUID()}`));
    await expect(save("x", workspace, join(dir, "y.txt"))).rejects.toThrow(
      /target directory is outside the workspace/,
    );
    expect(existsSync(dir)).toBe(false);
  });

  it("creates a deep new path under the linked root", async () => {
    const { base, workspace } = linkedWorkspace();
    const out = await save("deep", workspace, "a/b/c/f.txt");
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

  it("says a body was cut, whatever its media type", () => {
    const [head, ...rest] = texts(body("partial"), 200, { truncated: true });
    expect(head).toBe("[api_call status=200]\n[response truncated by the proxy's size limit]");
    expect(rest).toEqual(["partial"]);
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
