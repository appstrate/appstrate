// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the sidecar's `/mcp` resource surface:
 *   - `resources/list` + `resources/read` backed by the run-scoped blob cache.
 *   - `api_call` spilling oversized / binary upstream responses to
 *     `resource_link` blocks.
 *
 * The tests reuse the same `rpc()` JSON-RPC helper pattern as
 * `mcp.test.ts` to keep the wire contract honest.
 */

import { createInProcessPair, wrapClient } from "@appstrate/mcp-transport";
import { McpHost } from "../mcp-host.ts";
import { describe, it, expect, mock } from "bun:test";
import { buildSidecarRuntimeDeps, type AppDeps } from "../app.ts";
import { createTestApp } from "./helpers/authed-app.ts";
import { buildApiCallHost } from "./helpers/api-call-host.ts";
import { type CredentialsResponse } from "../helpers.ts";
import { noJournal } from "./helpers/call-journal.ts";

function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    config: {
      platformApiUrl: "http://localhost:3000",
      runToken: "test-token",
      proxyUrl: "",
    },
    cookieJar: new Map(),
    isReady: () => true,
    fetchFn: mock(
      async () =>
        new Response('{"ok":true}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ) as unknown as typeof fetch,
    runId: "run-test",
    ...overrides,
  };
}

/**
 * Build the `/mcp` app with `test__api_call` hosted on an McpHost and the
 * SAME run-scoped blob store wired into the outer server's resource
 * provider — so a `resource_link` spilled by the in-process api_call tool
 * resolves via `resources/read` across the McpHost boundary.
 */
async function makeResourcesApp(overrides: Partial<AppDeps> = {}) {
  const appDeps = makeDeps(overrides);
  const runtimeDeps = buildSidecarRuntimeDeps(appDeps, null);
  const host = await buildApiCallHost(
    [
      {
        namespace: "test",
        integrationId: "@test/integ",
        connectionId: "conn-1",
        journal: noJournal,
        declaredUris: ["https://api.example.com/**"],
        fetchCredentials: integResCreds,
        refreshCredentials: integResCreds,
      },
    ],
    runtimeDeps,
  );
  return createTestApp({
    ...appDeps,
    blobStore: runtimeDeps.blobStore,
    mcpToolsProvider: () => host.buildTools(),
  });
}

const integResCreds = async (): Promise<CredentialsResponse> => ({
  credentials: { access_token: "test-123" },
  authorizedUris: ["https://api.example.com/**"],
  allowAllUris: false,
  credentialHeaderName: "Authorization",
  credentialHeaderPrefix: "Bearer ",
  credentialFieldName: "access_token",
});

async function rpc(
  app: ReturnType<typeof createTestApp>,
  payload: { method: string; params?: Record<string, unknown>; id?: number },
): Promise<{
  status: number;
  json: { result?: unknown; error?: { code: number; message: string } };
}> {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      // The sidecar's DNS-rebinding guard requires a recognised Host;
      // Hono's in-process app.request() does not synthesise one.
      Host: "localhost",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      method: payload.method,
      ...(payload.params !== undefined ? { params: payload.params } : {}),
      id: payload.id ?? 1,
    }),
  });
  return {
    status: res.status,
    json: (await res.json()) as { result?: unknown; error?: { code: number; message: string } },
  };
}

describe("POST /mcp — api_call resource spillover", () => {
  it("returns a resource_link block for binary upstream responses", async () => {
    const fetchFn = mock(
      async () =>
        new Response(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]), {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const res = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: {
          target: "https://api.example.com/document.pdf",
        },
      },
    });
    const result = res.json.result as {
      content: Array<{ type: string; uri?: string; mimeType?: string; name?: string }>;
      isError?: boolean;
    };
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.type).toBe("resource_link");
    expect(result.content[0]!.mimeType).toBe("application/pdf");
    expect(result.content[0]!.uri).toMatch(/^appstrate:\/\/tool-output\/run-test\/[A-Z0-9]{26}$/);
  });

  it("treats OOXML media types as binary even though their subtype contains xml", async () => {
    // Drive serves .xlsx as this MIME type. It is a ZIP container, not XML
    // text: decoding its invalid UTF-8 bytes turns them into U+FFFD and makes
    // a responseMode.toFile download irreversibly corrupt.
    const xlsxBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x80, 0xc3, 0x28, 0x00]);
    const fetchFn = mock(
      async () =>
        new Response(xlsxBytes, {
          status: 200,
          headers: {
            "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const callRes = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: { target: "https://api.example.com/book.xlsx" },
      },
    });
    const callResult = callRes.json.result as {
      content: Array<{ type: string; uri?: string; mimeType?: string }>;
    };
    expect(callResult.content[0]!.type).toBe("resource_link");
    expect(callResult.content[0]!.mimeType).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );

    const readRes = await rpc(app, {
      method: "resources/read",
      params: { uri: callResult.content[0]!.uri! },
    });
    const readResult = readRes.json.result as { contents: Array<{ blob?: string }> };
    const actual = Uint8Array.from(atob(readResult.contents[0]!.blob!), (c) => c.charCodeAt(0));
    expect(actual).toEqual(xlsxBytes);
  });

  it("keeps application/x-ndjson on the text path", async () => {
    // Regression guard for the FIX, not the bug: tightening the old
    // `contentType.includes("json")` substring match into an exact media-type
    // test is what stops OOXML corruption, but a hand-written list of exact
    // types silently drops the streaming-JSON family (ndjson, jsonl,
    // json-seq) that the substring used to cover. Those are text, and an
    // agent must get them as readable text rather than an opaque blob link.
    const body = '{"a":1}\n{"a":2}\n';
    const fetchFn = mock(
      async () =>
        new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const res = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: { target: "https://api.example.com/stream.ndjson" },
      },
    });
    const result = res.json.result as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(result.content[0]!.type).toBe("text");
    expect(result.content[0]!.text).toBe(body);
  });

  it("reads a spilled XML body back as text, not base64", async () => {
    // `responseToToolResult` and the resource provider used to carry separate
    // predicates that disagreed on the XML family: a body spilled through the
    // TEXT path (stored as UTF-8 bytes) came back base64-encoded because the
    // reader only recognised `text/*` and `json`. Both now share one predicate,
    // so what goes in as text comes out as text.
    const xml = `<?xml version="1.0"?><root>${"<item>x</item>".repeat(4000)}</root>`;
    const fetchFn = mock(
      async () =>
        new Response(xml, {
          status: 200,
          headers: { "Content-Type": "application/xml; charset=utf-8" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const callRes = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: { target: "https://api.example.com/feed.xml" },
      },
    });
    const callResult = callRes.json.result as {
      content: Array<{ type: string; uri?: string }>;
    };
    expect(callResult.content[0]!.type).toBe("resource_link");

    const readRes = await rpc(app, {
      method: "resources/read",
      params: { uri: callResult.content[0]!.uri! },
    });
    const readResult = readRes.json.result as {
      contents: Array<{ text?: string; blob?: string }>;
    };
    expect(readResult.contents[0]!.blob).toBeUndefined();
    expect(readResult.contents[0]!.text).toBe(xml);
  });

  it("spills oversized text responses to a resource_link", async () => {
    // Generate a JSON body well above the 32 KB inline threshold.
    const big = JSON.stringify({ data: "x".repeat(40 * 1024) });
    const fetchFn = mock(
      async () =>
        new Response(big, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const res = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: {
          target: "https://api.example.com/large.json",
        },
      },
    });
    const result = res.json.result as {
      content: Array<{ type: string; uri?: string; mimeType?: string }>;
      isError?: boolean;
    };
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.type).toBe("resource_link");
    expect(result.content[0]!.mimeType).toContain("json");
  });

  it("spills 500 KB text bodies cleanly (no [truncated] marker leaking into the JSON)", async () => {
    // Regression test: previously a body in [256 KB, 1 MB] was capped at
    // MAX_RESPONSE_SIZE before the spillover branch decided to spill, so
    // the stored blob was truncated and carried the `[truncated: ...]`
    // marker that polluted downstream JSON parsing.
    const big = JSON.stringify({ data: "x".repeat(500 * 1024) }); // ~500 KB > 256 KB
    const fetchFn = mock(
      async () =>
        new Response(big, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const callRes = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: {
          target: "https://api.example.com/medium.json",
        },
      },
    });
    const callResult = callRes.json.result as {
      content: Array<{ type: string; uri?: string }>;
    };
    expect(callResult.content[0]!.type).toBe("resource_link");
    const uri = callResult.content[0]!.uri!;

    // Read the spilled blob — content must round-trip byte-exact, with
    // no `[truncated]` marker appended.
    const readRes = await rpc(app, { method: "resources/read", params: { uri } });
    const readResult = readRes.json.result as {
      contents: Array<{ text?: string }>;
    };
    expect(readResult.contents[0]!.text).toBe(big);
    expect(readResult.contents[0]!.text).not.toContain("[truncated");
  });

  it("spills 5 MB binary payloads instead of refusing them", async () => {
    // Regression test for the binary path: previously the read was capped
    // at MAX_RESPONSE_SIZE (256 KB) before the spillover branch, so any
    // binary >256 KB was refused with a tool-level error even when a blob
    // store was configured.
    const pdfBytes = new Uint8Array(5 * 1024 * 1024); // 5 MB
    pdfBytes[0] = 0x25; // %
    pdfBytes[1] = 0x50; // P
    pdfBytes[2] = 0x44; // D
    pdfBytes[3] = 0x46; // F
    pdfBytes[pdfBytes.length - 1] = 0xff;
    const fetchFn = mock(
      async () =>
        new Response(pdfBytes, {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const callRes = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: {
          target: "https://api.example.com/large.pdf",
        },
      },
    });
    const callResult = callRes.json.result as {
      content: Array<{ type: string; uri?: string; mimeType?: string }>;
      isError?: boolean;
    };
    expect(callResult.isError).toBeUndefined();
    expect(callResult.content[0]!.type).toBe("resource_link");
    expect(callResult.content[0]!.mimeType).toBe("application/pdf");

    // Read the blob and verify the full 5 MB is retained byte-exact.
    const readRes = await rpc(app, {
      method: "resources/read",
      params: { uri: callResult.content[0]!.uri! },
    });
    const readResult = readRes.json.result as {
      contents: Array<{ blob?: string }>;
    };
    const decoded = Uint8Array.from(atob(readResult.contents[0]!.blob!), (c) => c.charCodeAt(0));
    expect(decoded.byteLength).toBe(pdfBytes.byteLength);
    expect(decoded[0]).toBe(0x25);
    expect(decoded[decoded.length - 1]).toBe(0xff);
  });

  it("inlines small text responses as before (no behaviour change for typical traffic)", async () => {
    const fetchFn = mock(
      async () =>
        new Response('{"ok":true,"size":"small"}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const res = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: {
          target: "https://api.example.com/ping",
        },
      },
    });
    const result = res.json.result as { content: Array<{ type: string; text?: string }> };
    expect(result.content[0]!.type).toBe("text");
    expect(result.content[0]!.text).toBe('{"ok":true,"size":"small"}');
  });
});

// Regression guard for #876: api_call must NOT declare an `outputSchema`,
// and must NOT attach a `structuredContent` that fails to mirror `content`.
// Declaring the schema forces the MCP SDK client to demand structuredContent
// on every non-error result; a client that then prefers structuredContent
// (Claude Code, VS Code) hands the model `{"status":200}` and discards the
// response body. The status travels on `_meta` instead.
describe("POST /mcp — api_call response body survives (no outputSchema / no structuredContent)", () => {
  it("advertises no outputSchema on the api_call descriptor through the McpHost", async () => {
    const app = await makeResourcesApp();
    const res = await rpc(app, { method: "tools/list" });
    const { tools } = res.json.result as {
      tools: Array<{ name: string; outputSchema?: unknown }>;
    };
    const apiCall = tools.find((t) => t.name === "test__api_call");
    expect(apiCall).toBeDefined();
    expect(apiCall!.outputSchema).toBeUndefined();
  });

  it("returns the body in content with no structuredContent, status on _meta", async () => {
    const app = await makeResourcesApp();
    const res = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: { target: "https://api.example.com/ping" },
      },
    });
    const result = res.json.result as {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
      structuredContent?: unknown;
      _meta?: Record<string, { status?: number }>;
    };
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toBeUndefined();
    // The body — not `{"status":200}` — is what the model must receive.
    expect(JSON.parse(result.content[0]!.text!)).toEqual({ ok: true });
    expect(result._meta?.["dev.appstrate/upstream"]?.status).toBe(200);
  });

  it("returns an upstream error body in content with no structuredContent", async () => {
    const fetchFn = mock(
      async () =>
        new Response('{"error":"nope"}', {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const res = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: { target: "https://api.example.com/missing" },
      },
    });
    const result = res.json.result as {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
      structuredContent?: unknown;
      _meta?: Record<string, { status?: number }>;
    };
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse(result.content[0]!.text!)).toEqual({ error: "nope" });
    expect(result._meta?.["dev.appstrate/upstream"]?.status).toBe(404);
    // An upstream answer is no proxy failure: no code.
    expect(result._meta?.["dev.appstrate/api-call-error"]).toBeUndefined();
  });

  it("carries a refused call's code apart from an upstream status of 0", async () => {
    const fetchFn = mock(async () => new Response("unreachable"));
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const res = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: { target: "https://other.example.com/x" },
      },
    });
    const result = res.json.result as { isError?: boolean; _meta?: Record<string, unknown> };
    expect(result.isError).toBe(true);
    expect(result._meta?.["dev.appstrate/upstream"]).toEqual({ status: 0, headers: {} });
    expect(result._meta?.["dev.appstrate/api-call-error"]).toEqual({ code: "unauthorized_target" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("carries a post-send failure's code beside an upstream status of 0", async () => {
    const fetchFn = mock(async () => {
      throw new DOMException("deadline exceeded", "TimeoutError");
    });
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const res = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: { target: "https://api.example.com/slow" },
      },
    });
    const result = res.json.result as { isError?: boolean; _meta?: Record<string, unknown> };
    expect(fetchFn).toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result._meta?.["dev.appstrate/upstream"]).toEqual({ status: 0, headers: {} });
    expect(result._meta?.["dev.appstrate/api-call-error"]).toEqual({ code: "upstream_timeout" });
  });
});

describe("POST /mcp — resources/list + resources/read", () => {
  it("reads a hosted tool link on the connection which emitted it, including later refusals", async () => {
    const deps = makeDeps();
    const runtime = buildSidecarRuntimeDeps(deps, null);
    const host = new McpHost({ outputBudget: runtime });
    const shared = "records://service/42";
    let firstActive = true;
    const upstreams = await Promise.all(
      ["first", "second"].map(async (namespace) => {
        const pair = await createInProcessPair(
          [
            {
              descriptor: { name: "link", inputSchema: { type: "object" } },
              handler: async () => ({
                content: [{ type: "resource_link", name: "record.txt", uri: shared }],
              }),
            },
          ],
          {
            resources: {
              list: () => [],
              read: async (uri) => {
                if (namespace === "first" && !firstActive) throw new Error("access revoked");
                return { contents: [{ uri, text: namespace }] };
              },
            },
          },
        );
        return { namespace, pair };
      }),
    );
    try {
      for (const { namespace, pair } of upstreams) {
        await host.register({
          integrationId: namespace,
          namespace,
          client: wrapClient(pair.client, { close: async () => {} }),
        });
      }
      const app = createTestApp({
        ...deps,
        blobStore: runtime.blobStore,
        mcpToolsProvider: () => host.buildTools(),
      });
      const handles = [];
      for (const { namespace } of upstreams) {
        const { json } = await rpc(app, {
          method: "tools/call",
          params: { name: `${namespace}__link`, arguments: {} },
        });
        const uri = (json.result as { content: { uri: string }[] }).content[0]!.uri;
        expect(uri).toStartWith("appstrate://tool-output/run-test/");
        const read = await rpc(app, { method: "resources/read", params: { uri } });
        expect(read.json.result).toMatchObject({ contents: [{ uri, text: namespace }] });
        handles.push(uri);
      }
      expect(handles[0]).not.toBe(handles[1]);
      firstActive = false;
      const denied = await rpc(app, { method: "resources/read", params: { uri: handles[0] } });
      expect(denied.json.error).toBeDefined();
    } finally {
      for (const { pair } of upstreams) await pair.close();
    }
  });

  it("returns an empty resources/list initially", async () => {
    const app = await makeResourcesApp();
    const res = await rpc(app, { method: "resources/list" });
    const result = res.json.result as { resources: unknown[] };
    expect(result.resources).toEqual([]);
  });

  it("reads a resource that was previously spilled by api_call", async () => {
    const pdfBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff]);
    const fetchFn = mock(
      async () =>
        new Response(pdfBytes, {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });

    // 1. Call api_call to spill bytes into the blob cache.
    const callRes = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: {
          target: "https://api.example.com/document.pdf",
        },
      },
    });
    const callResult = callRes.json.result as { content: Array<{ uri: string }> };
    const uri = callResult.content[0]!.uri;
    expect(uri).toMatch(/^appstrate:\/\/tool-output\/run-test\//);

    // 2. Read the resource and verify the bytes round-trip.
    const readRes = await rpc(app, {
      method: "resources/read",
      params: { uri },
    });
    const readResult = readRes.json.result as {
      contents: Array<{ uri: string; mimeType: string; blob?: string; text?: string }>;
    };
    expect(readResult.contents).toHaveLength(1);
    expect(readResult.contents[0]!.uri).toBe(uri);
    expect(readResult.contents[0]!.mimeType).toBe("application/pdf");
    expect(readResult.contents[0]!.blob).toBeDefined();
    // Decode base64 → bytes match.
    const decoded = Uint8Array.from(atob(readResult.contents[0]!.blob!), (c) => c.charCodeAt(0));
    expect(decoded).toEqual(pdfBytes);
  });

  it("reads text resources as `text` rather than `blob`", async () => {
    // Spill a large JSON to force the resource path.
    const big = JSON.stringify({ x: "y".repeat(40 * 1024) });
    const fetchFn = mock(
      async () =>
        new Response(big, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const app = await makeResourcesApp({ fetchFn: fetchFn as unknown as typeof fetch });
    const callRes = await rpc(app, {
      method: "tools/call",
      params: {
        name: "test__api_call",
        arguments: {
          target: "https://api.example.com/large.json",
        },
      },
    });
    const callResult = callRes.json.result as { content: Array<{ uri: string }> };
    const uri = callResult.content[0]!.uri;

    const readRes = await rpc(app, {
      method: "resources/read",
      params: { uri },
    });
    const readResult = readRes.json.result as {
      contents: Array<{ uri: string; text?: string; blob?: string }>;
    };
    expect(readResult.contents[0]!.text).toBe(big);
    expect(readResult.contents[0]!.blob).toBeUndefined();
  });

  it("rejects reads for unknown URIs with ResourceNotFound (-32002)", async () => {
    const app = await makeResourcesApp();
    const res = await rpc(app, {
      method: "resources/read",
      params: { uri: "appstrate://tool-output/run-test/01HZX0Q3ABCDEFGHJKMNPQRSTV" },
    });
    expect(res.json.error).toBeDefined();
    expect(res.json.error!.code).toBe(-32002);
    expect(res.json.error!.message).toMatch(/Resource not found/);
  });

  it("rejects reads for cross-run URIs (security invariant)", async () => {
    const app = await makeResourcesApp(); // runId = run-test
    const res = await rpc(app, {
      method: "resources/read",
      params: { uri: "appstrate://tool-output/run-other/01HZX0Q3ABCDEFGHJKMNPQRSTV" },
    });
    expect(res.json.error).toBeDefined();
    expect(res.json.error!.code).toBe(-32002);
  });

  it("rejects reads for malformed URIs", async () => {
    const app = await makeResourcesApp();
    const res = await rpc(app, {
      method: "resources/read",
      params: { uri: "file:///etc/passwd" },
    });
    expect(res.json.error).toBeDefined();
    expect(res.json.error!.code).toBe(-32002);
  });
});
