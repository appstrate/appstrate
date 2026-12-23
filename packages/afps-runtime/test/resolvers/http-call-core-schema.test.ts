// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Unit tests for the Zod-first api_call argument schema (Task 1).
 *
 * Verifies:
 *  - Valid argument shapes parse correctly via apiCallRequestSchema
 *  - Invalid shapes surface ResolverError with a helpful message when
 *    execute() is called (end-to-end path through makeApiCallTool)
 *  - The generated JSON schema has the expected structural shape
 */

import { describe, it, expect } from "bun:test";
import { z } from "zod";
import {
  API_CALL_BODY_FROM_FILE_RULE,
  apiCallRequestSchema,
  apiCallTargetJsonSchema,
  makeApiCallTool,
  workspaceApiCallRequestSchema,
  ABSOLUTE_MAX_RESPONSE_SIZE,
} from "../../src/resolvers/http-call-core.ts";
import { ResolverError } from "../../src/errors.ts";
import type { ApiCallRequest, ApiCallResponse } from "../../src/resolvers/http-call-core.ts";
import type { RunEvent, ToolContext } from "../../src/resolvers/index.ts";

// ─── Fixtures ────────────────────────────────────────────────────────────────

function makeCtx(workspace = "/tmp/ws"): ToolContext {
  return {
    workspace,
    toolCallId: "tc_test",
    runId: "run_test",
    signal: new AbortController().signal,
    emit: (_e: RunEvent) => {},
  };
}

/** A no-op call fn that returns 200 JSON. */
function noopCall(): Promise<ApiCallResponse> {
  return Promise.resolve({
    status: 200,
    headers: { "content-type": "application/json" },
    body: { kind: "text", text: "{}" },
  });
}

function makeTool() {
  return makeApiCallTool(noopCall, { name: "acme_p__api_call", description: "Call it." });
}

// ─── Schema parse tests ───────────────────────────────────────────────────────

describe("apiCallRequestSchema — valid inputs", () => {
  it("accepts a templated port, as the published JSON schema does", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "GET",
      target: "https://a.com:{{port}}/x",
    });
    expect(result.success).toBe(true);
  });

  it("parses a minimal request (method + target only)", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "GET",
      target: "https://api.example.com/x",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.method).toBe("GET");
    expect(result.data.target).toBe("https://api.example.com/x");
  });

  it("parses a string body", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: '{"key":"value"}',
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.body).toBe('{"key":"value"}');
  });

  it("parses a { fromFile } body", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/upload",
      body: { fromFile: "uploads/file.pdf" },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.body).toEqual({ fromFile: "uploads/file.pdf" });
  });

  it("parses a { fromBytes } body with encoding", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/upload",
      body: { fromBytes: "aGVsbG8=", encoding: "base64" },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const body = result.data.body;
    expect(body).toMatchObject({ fromBytes: "aGVsbG8=", encoding: "base64" });
  });

  it("parses a multipart body with text parts", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/form",
      body: { multipart: [{ name: "field1", value: "hello" }] },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const body = result.data.body as { multipart: unknown[] };
    expect(body.multipart).toHaveLength(1);
  });

  it("parses a multipart text part with explicit contentType (Drive metadata pattern)", () => {
    // Google Drive multipart resumable upload requires the JSON metadata
    // part to carry `Content-Type: application/json` — without this knob
    // callers had to base64-encode the JSON via `fromBytes`.
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart",
      body: {
        multipart: [
          {
            name: "metadata",
            value: '{"name":"file.xlsx","parents":["folder123"]}',
            contentType: "application/json; charset=UTF-8",
          },
          {
            name: "media",
            fromFile: "out.xlsx",
            contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          },
        ],
      },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    const body = result.data.body as {
      multipart: Array<{ name: string; value?: string; contentType?: string }>;
    };
    expect(body.multipart[0]?.contentType).toBe("application/json; charset=UTF-8");
  });

  it("parses a multipart body mixing text + file + bytes parts", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/form",
      body: {
        multipart: [
          { name: "description", value: "test upload" },
          {
            name: "file",
            fromFile: "uploads/doc.pdf",
            filename: "doc.pdf",
            contentType: "application/pdf",
          },
          { name: "thumb", fromBytes: "aGVsbG8=", encoding: "base64", filename: "thumb.png" },
        ],
      },
    });
    expect(result.success).toBe(true);
  });

  it("parses null body", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "DELETE",
      target: "https://api.example.com/x",
      body: null,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.body).toBeNull();
  });

  it("parses a request with no body (undefined)", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "GET",
      target: "https://api.example.com/x",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.body).toBeUndefined();
  });

  it("parses responseMode with toFile and maxInlineBytes", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "GET",
      target: "https://api.example.com/x",
      responseMode: { toFile: "downloads/out.bin", maxInlineBytes: 512 * 1024 },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.responseMode?.toFile).toBe("downloads/out.bin");
    expect(result.data.responseMode?.maxInlineBytes).toBe(524288);
  });

  it("refuses an empty toFile", () => {
    const args = { target: "https://api.example.com/x", responseMode: { toFile: "" } };
    expect(apiCallRequestSchema.safeParse(args).success).toBe(false);
    expect(workspaceApiCallRequestSchema.safeParse(args).success).toBe(false);
  });

  it("parses all HTTP methods", () => {
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"] as const) {
      const result = apiCallRequestSchema.safeParse({
        method,
        target: "https://api.example.com/x",
      });
      expect(result.success).toBe(true);
    }
  });

  // Regression: `substituteBody` must be declared on the schema so
  // `safeParse` does NOT silently strip it before the resolver sees it.
  // Without this declaration, the `username/password` body-substitution
  // path is dead — the sidecar receives no opt-in flag and forwards
  // `{{email}}` / `{{password}}` placeholders verbatim to upstream
  // instead of resolving them.
  it("preserves substituteBody=true through safeParse", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/login",
      body: '{"login":"{{email}}","password":"{{password}}"}',
      substituteBody: true,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.substituteBody).toBe(true);
  });

  it("preserves substituteBody=false through safeParse", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: "literal",
      substituteBody: false,
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.substituteBody).toBe(false);
  });

  it("treats missing substituteBody as undefined (default off)", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: "no opt-in",
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.substituteBody).toBeUndefined();
  });

  it("rejects substituteBody as a non-boolean", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      substituteBody: "yes",
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some((i) => i.path.includes("substituteBody"))).toBe(true);
  });
});

describe("apiCallRequestSchema — invalid inputs", () => {
  it("rejects unknown method", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "FOO",
      target: "https://api.example.com/x",
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some((i) => i.path.includes("method"))).toBe(true);
  });

  it("rejects body.fromFile as non-string", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: { fromFile: 123 },
    });
    expect(result.success).toBe(false);
  });

  // Not a rejection: an unknown sibling key is STRIPPED, and that is the
  // contract worth pinning. The parsed body is what the resolver forwards
  // upstream, so a loosened object schema here would ship a model-invented
  // key into someone else's API instead of dropping it.
  it("strips an unknown sibling key from the fromFile body instead of forwarding it", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: { fromFile: "uploads/f.pdf", extraKey: "surprise" },
    });
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.body).toEqual({ fromFile: "uploads/f.pdf" });
  });

  it("rejects multipart array with 0 items", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: { multipart: [] },
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    const msgs = result.error.issues.map((i) => i.message);
    expect(msgs.some((m) => m.toLowerCase().includes("too small") || m.includes("1"))).toBe(true);
  });

  it("rejects multipart part missing both value/fromFile/fromBytes", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: { multipart: [{ name: "broken" }] },
    });
    expect(result.success).toBe(false);
  });

  it("rejects maxInlineBytes above ABSOLUTE_MAX_RESPONSE_SIZE", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "GET",
      target: "https://api.example.com/x",
      responseMode: { maxInlineBytes: ABSOLUTE_MAX_RESPONSE_SIZE + 1 },
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues.some((i) => i.path.join(".").includes("maxInlineBytes"))).toBe(true);
  });
});

// ─── Multipart part header-injection guard ────────────────────────────────────
//
// `name`, `filename`, and `contentType` on multipart parts land verbatim in
// part headers (`Content-Disposition`, `Content-Type`). Any CR / LF / NUL
// byte would either inject extra headers or split the multipart envelope.
// The schema rejects them at parse time so the transport layer never has
// to think about it.

describe("apiCallRequestSchema — target", () => {
  const accepts = (target: string) =>
    apiCallRequestSchema.safeParse({ method: "GET", target }).success;

  it("accepts an http(s) URL with {{field}}s in the path, query or host", () => {
    expect(accepts("https://share.garmin.com/feed/share/{{mapshare_id}}")).toBe(true);
    expect(accepts("https://api.example.com/x?id={{id}}&k={{ key }}")).toBe(true);
    expect(accepts("https://{{tenant}}.example.com/x")).toBe(true);
    expect(accepts("HTTPS://api.example.com/x")).toBe(true);
    expect(accepts("{{base_url}}/x")).toBe(true);
  });

  it("accepts a base-URL {{field}} followed by a query or a fragment", () => {
    expect(accepts("{{base_url}}?d1=2026-01-01")).toBe(true);
    expect(accepts("{{base_url}}#f")).toBe(true);
    expect(accepts("{{base_url}}")).toBe(true);
  });

  it("rejects a {{field}} that does not stand for a whole base URL", () => {
    for (const target of [
      "{{base_url}}x",
      "{{base_url}}.evil.com",
      "{{a}}{{b}}",
      "x{{base_url}}",
    ]) {
      expect(accepts(target)).toBe(false);
    }
  });

  it("rejects a non-http(s) scheme, an empty host and garbage", () => {
    for (const target of [
      "ftp://api.example.com/x",
      "javascript:alert(1)",
      "https://",
      "not a url",
    ]) {
      expect(accepts(target)).toBe(false);
    }
  });

  it("rejects a backslash in the authority: WHATWG reads it as a path delimiter", () => {
    expect(accepts("https://api.x.com\\{{seg}}")).toBe(false);
    expect(accepts("https://api.x.com/a\\b")).toBe(true);
  });

  it("publishes no `format: uri`, which refuses `{` and `}`", () => {
    expect(JSON.stringify(apiCallTargetJsonSchema)).not.toContain('"format"');
  });
});

describe("apiCallRequestSchema — multipart header-injection guard", () => {
  const baseRequest = (
    part: Record<string, unknown>,
  ): Parameters<typeof apiCallRequestSchema.safeParse>[0] => ({
    method: "POST",
    target: "https://api.example.com/x",
    body: { multipart: [part] },
  });

  for (const [label, char] of [
    ["CR", "\r"],
    ["LF", "\n"],
    ["CRLF", "\r\n"],
    ["NUL", "\0"],
  ] as const) {
    it(`rejects ${label} in text part contentType`, () => {
      const result = apiCallRequestSchema.safeParse(
        baseRequest({
          name: "metadata",
          value: "{}",
          contentType: `application/json${char}X-Injected: yes`,
        }),
      );
      expect(result.success).toBe(false);
    });

    it(`rejects ${label} in text part name`, () => {
      const result = apiCallRequestSchema.safeParse(
        baseRequest({ name: `field${char}X-Injected`, value: "v" }),
      );
      expect(result.success).toBe(false);
    });

    it(`rejects ${label} in file part filename`, () => {
      const result = apiCallRequestSchema.safeParse(
        baseRequest({ name: "f", fromFile: "x.bin", filename: `a${char}b.bin` }),
      );
      expect(result.success).toBe(false);
    });

    it(`rejects ${label} in file part contentType`, () => {
      const result = apiCallRequestSchema.safeParse(
        baseRequest({
          name: "f",
          fromFile: "x.bin",
          contentType: `application/octet-stream${char}X-Injected: yes`,
        }),
      );
      expect(result.success).toBe(false);
    });

    it(`rejects ${label} in bytes part filename`, () => {
      const result = apiCallRequestSchema.safeParse(
        baseRequest({
          name: "b",
          fromBytes: "aGVsbG8=",
          encoding: "base64",
          filename: `evil${char}.bin`,
        }),
      );
      expect(result.success).toBe(false);
    });
  }
});

// ─── Multipart part edge cases ────────────────────────────────────────────────

describe("apiCallRequestSchema — multipart part edge cases", () => {
  it("accepts empty-string contentType (treated as plain absent value at runtime)", () => {
    // Empty string is structurally valid (no CR/LF/NUL) — the runtime path
    // treats falsy `contentType` as "use the default". Documenting the
    // boundary so a future tightening to `.min(1)` is an explicit decision,
    // not a silent regression.
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: { multipart: [{ name: "f", value: "v", contentType: "" }] },
    });
    expect(result.success).toBe(true);
  });

  it("accepts Unicode (emoji, CJK) in text part value", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: {
        multipart: [{ name: "comment", value: "こんにちは 🌸 émoji" }],
      },
    });
    expect(result.success).toBe(true);
  });

  it("accepts charset variations on contentType (UTF-8, utf-8, lower)", () => {
    for (const ct of [
      "application/json",
      "application/json; charset=UTF-8",
      "application/json; charset=utf-8",
      "application/json;charset=UTF-8",
      "text/plain; charset=ISO-8859-1",
    ]) {
      const result = apiCallRequestSchema.safeParse({
        method: "POST",
        target: "https://api.example.com/x",
        body: { multipart: [{ name: "metadata", value: "{}", contentType: ct }] },
      });
      expect(result.success).toBe(true);
    }
  });

  it("accepts a very long contentType (4 KB) — no built-in length limit", () => {
    const longCt = "application/json; charset=UTF-8; " + "x=".repeat(2000);
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: { multipart: [{ name: "metadata", value: "{}", contentType: longCt }] },
    });
    expect(result.success).toBe(true);
  });

  it("rejects unknown keys on a text part (.strict() schema)", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: { multipart: [{ name: "f", value: "v", typo: "extra" }] },
    });
    expect(result.success).toBe(false);
  });

  it("rejects unknown keys on a file part (.strict() schema)", () => {
    const result = apiCallRequestSchema.safeParse({
      method: "POST",
      target: "https://api.example.com/x",
      body: { multipart: [{ name: "f", fromFile: "x.pdf", encoding: "base64" }] },
    });
    // `encoding` is not valid on file parts — only on bytes parts
    expect(result.success).toBe(false);
  });
});

// ─── execute() integration — ResolverError on invalid args ───────────────────

describe("makeApiCallTool execute() — validation errors surface as ResolverError", () => {
  it("throws ResolverError RESOLVER_BODY_INVALID when method is invalid", async () => {
    const tool = makeTool();
    try {
      await tool.execute({ method: "FOO", target: "https://api.example.com/x" }, makeCtx());
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ResolverError);
      expect((err as ResolverError).code).toBe("RESOLVER_BODY_INVALID");
      expect((err as ResolverError).message).toContain("method");
    }
  });

  it("throws ResolverError RESOLVER_BODY_INVALID when multipart is empty", async () => {
    const tool = makeTool();
    try {
      await tool.execute(
        { method: "POST", target: "https://api.example.com/x", body: { multipart: [] } },
        makeCtx(),
      );
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ResolverError);
      expect((err as ResolverError).code).toBe("RESOLVER_BODY_INVALID");
    }
  });

  it("sends a JSON body as text, typed unless the call types it", async () => {
    const sent: ApiCallRequest[] = [];
    const tool = makeApiCallTool(
      (req) => {
        sent.push(req);
        return noopCall();
      },
      { name: "acme_p__api_call", description: "Call it." },
    );
    const call = { method: "POST", target: "https://api.example.com/x" };
    await tool.execute({ ...call, body: { url: "https://a.test", tags: ["x"] } }, makeCtx());
    const typed = { "content-type": "application/vnd.api+json" };
    await tool.execute({ ...call, headers: typed, body: { a: 1 } }, makeCtx());
    await tool.execute({ ...call, body: '{"a":1}' }, makeCtx());
    const json = { "Content-Type": "application/json" };
    expect(sent.map(({ headers, body }) => ({ headers, body }))).toEqual([
      { headers: json, body: '{"url":"https://a.test","tags":["x"]}' },
      { headers: typed, body: '{"a":1}' },
      { headers: undefined, body: '{"a":1}' },
    ]);
  });

  it("types a .json file body as JSON, unless the call types it, and no other file", async () => {
    const sent: ApiCallRequest[] = [];
    const tool = makeApiCallTool(
      (req) => {
        sent.push(req);
        return noopCall();
      },
      { name: "acme_p__api_call", description: "Call it." },
    );
    const headersFor = async (fromFile: string, headers?: Record<string, string>) => {
      await tool.execute(
        {
          method: "POST",
          target: "https://api.example.com/x",
          ...(headers ? { headers } : {}),
          body: { fromFile },
        },
        makeCtx(),
      );
      const { headers: received, body } = sent.pop()!;
      expect(body).toEqual({ fromFile });
      return received;
    };
    const json = { "Content-Type": "application/json" };
    expect(await headersFor("out/record.json")).toEqual(json);
    expect(await headersFor("RECORD.JSON")).toEqual(json);
    expect(await headersFor("a.json", { "X-Trace": "1" })).toEqual({ "X-Trace": "1", ...json });
    for (const name of ["Content-Type", "content-type", "CONTENT-TYPE"]) {
      const typed = { [name]: "application/vnd.api+json" };
      expect(await headersFor("a.json", typed)).toEqual(typed);
    }
    for (const path of ["a.csv", "a.ndjson", "a.json.gz", "a.json/data", "json"]) {
      expect(await headersFor(path)).toBeUndefined();
    }
  });

  it("throws ResolverError RESOLVER_BODY_INVALID when fromFile is not a string", async () => {
    const tool = makeTool();
    try {
      // Casting to any to bypass TS — testing the runtime validation path.
      await tool.execute(
        { method: "POST", target: "https://api.example.com/x", body: { fromFile: 123 } } as any,
        makeCtx(),
      );
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ResolverError);
      expect((err as ResolverError).code).toBe("RESOLVER_BODY_INVALID");
    }
  });

  it("includes field path in the error message", async () => {
    const tool = makeTool();
    try {
      await tool.execute({ method: "TRACE", target: "https://api.example.com/x" }, makeCtx());
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(ResolverError);
      expect((err as ResolverError).message).toMatch(/method/);
    }
  });
});

// ─── Generated JSON schema structural checks ─────────────────────────────────

describe("generated JSON schema structure", () => {
  const schema = z.toJSONSchema(apiCallRequestSchema, { target: "draft-7" }) as Record<
    string,
    unknown
  >;

  it("is a JSON Schema object with required method and target", () => {
    expect(schema.type).toBe("object");
    const required = schema.required as string[];
    expect(required).toContain("method");
    expect(required).toContain("target");
  });

  it("has additionalProperties: false on the root object", () => {
    expect(schema.additionalProperties).toBe(false);
  });

  it("includes method enum with all HTTP verbs", () => {
    const props = schema.properties as Record<string, unknown>;
    const method = props["method"] as { enum?: string[] };
    expect(Array.isArray(method.enum)).toBe(true);
    expect(method.enum).toContain("GET");
    expect(method.enum).toContain("POST");
    expect(method.enum).toContain("DELETE");
  });

  it("includes body as a union (oneOf/anyOf)", () => {
    const props = schema.properties as Record<string, unknown>;
    const body = props["body"] as Record<string, unknown>;
    // Zod 4 uses anyOf for unions in draft-7 output
    const unionKey = body.anyOf ? "anyOf" : body.oneOf ? "oneOf" : null;
    expect(unionKey).not.toBeNull();
  });

  it("includes responseMode.maxInlineBytes with correct max", () => {
    const props = schema.properties as Record<string, unknown>;
    const rm = props["responseMode"] as Record<string, unknown>;
    // responseMode may be wrapped in anyOf if it's optional
    let rmProps: Record<string, unknown> | undefined;
    if (rm?.properties) {
      rmProps = rm.properties as Record<string, unknown>;
    } else if (rm?.anyOf) {
      const sub = (rm.anyOf as Array<Record<string, unknown>>).find((s) => s.properties);
      rmProps = sub?.properties as Record<string, unknown> | undefined;
    }
    expect(rmProps).toBeDefined();
    const mib = rmProps!["maxInlineBytes"] as Record<string, unknown>;
    expect(mib.maximum).toBe(ABSOLUTE_MAX_RESPONSE_SIZE);
  });

  it("includes description on the body field", () => {
    const props = schema.properties as Record<string, unknown>;
    const body = props["body"] as Record<string, unknown>;
    expect(typeof body.description).toBe("string");
    expect((body.description as string).length).toBeGreaterThan(0);
  });

  it("states the write-the-body-to-a-file rule on the body field", () => {
    const props = schema.properties as Record<string, unknown>;
    const body = props["body"] as Record<string, unknown>;
    expect(body.description as string).toContain(API_CALL_BODY_FROM_FILE_RULE);
  });
});
