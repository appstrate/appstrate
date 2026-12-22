// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * `isTextLikeMimeType` — the predicate that decides whether an `http_call`
 * response body is UTF-8 decoded or kept as raw bytes.
 *
 * A false positive here is data loss, not a mislabel: the decode is lossy
 * (`fatal: false` → U+FFFD) and irreversible once re-encoded. That is exactly
 * how a substring `includes("xml")` match once corrupted every OOXML file
 * downloaded through `responseMode.toFile` — an XLSX is a ZIP.
 *
 * This file replaces `http-call-core-mime-parity.test.ts`, which asserted that
 * a hand-copy of the media-type set agreed with `@appstrate/core/mime`. The
 * copy is gone (both layers now read `@appstrate/afps-shared/mime`), so a
 * parity assertion over a single source would assert nothing. What still needs
 * pinning is the behaviour this module adds on top of the shared predicate:
 * the `http_call`-only charset rule, and the fact that it cannot rescue a
 * binary container.
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { isTextLikeMimeType, serializeFetchResponse } from "../../src/resolvers/http-call-core.ts";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("isTextLikeMimeType", () => {
  it.each([
    "text/plain",
    "text/csv",
    "application/json",
    "application/vnd.api+json",
    "application/xml",
    "application/atom+xml",
    "application/vnd.oai.openapi+yaml",
    "image/svg+xml",
    "application/x-ndjson",
    "application/yaml",
    "application/x-www-form-urlencoded",
  ])("decodes %s as text", (contentType) => {
    expect(isTextLikeMimeType(contentType)).toBe(true);
  });

  // Regression: gating the charset rule on an ambiguous base type (see the
  // note on `isTextLikeMimeType`) silently demoted every text media type that
  // was NOT in `TEXT_SHAPED_MEDIA_TYPES` — it used to ride in on its charset
  // parameter alone. The fix is in `@appstrate/afps-shared/mime`, not here: a
  // text format must be classified as text with OR without a charset. Each of
  // these is asserted both ways, because passing only with the parameter would
  // mean the charset fallback is doing the work again.
  it.each([
    "application/toml",
    "application/sql",
    "application/graphql",
    "application/json5",
    "application/hjson",
    "application/sgml",
    "application/markdown",
    "application/x-markdown",
    "application/n-triples",
    "application/n-quads",
    "application/trig",
    "application/node",
    "application/typescript",
    "application/x-typescript",
    "application/dart",
    "application/x-shellscript",
    "application/pem-certificate-chain",
    "application/pgp-keys",
    "application/pgp-signature",
  ])("decodes %s as text with or without a charset parameter", (mime) => {
    expect(isTextLikeMimeType(mime)).toBe(true);
    expect(isTextLikeMimeType(`${mime}; charset=utf-8`)).toBe(true);
  });

  // The other half of the same sweep: formats whose common form is ASCII but
  // whose spec lets them embed raw bytes stay on the byte path, charset or
  // not. Listing them pins the boundary — a later "it's text really" addition
  // to the shared set has to argue with this test.
  it.each([
    "application/rtf", // \bin blocks carry raw bytes
    "application/postscript", // binary-token PostScript is a valid encoding
    "application/http", // a wrapped message whose body may be anything
    "application/wasm", // registry marks it compressible; it is still bytecode
  ])("keeps %s as bytes even with a charset parameter", (mime) => {
    expect(isTextLikeMimeType(mime)).toBe(false);
    expect(isTextLikeMimeType(`${mime}; charset=utf-8`)).toBe(false);
  });

  it.each([
    "application/octet-stream",
    "application/pdf",
    "image/png",
    "application/zip",
    XLSX,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel.sheet.macroenabled.12",
    "application/vnd.oasis.opendocument.spreadsheet",
    "application/epub+zip",
  ])("keeps %s as bytes", (contentType) => {
    expect(isTextLikeMimeType(contentType)).toBe(false);
  });

  it("treats an explicit charset parameter as a declaration of textness", () => {
    // The one rule this module adds over `@appstrate/afps-shared/mime`: an
    // upstream that bothers to declare a charset is telling us the body is
    // text, whatever the base type. The shared predicate stays media-type-only
    // because its other consumer (upload sniff enforcement) must not let a
    // caller talk a binary past the magic-byte check by appending a charset.
    expect(isTextLikeMimeType("application/octet-stream; charset=utf-8")).toBe(true);
    expect(isTextLikeMimeType("application/json;charset=UTF-8")).toBe(true);
    expect(isTextLikeMimeType("text/csv; charset=ISO-8859-1")).toBe(true);
  });

  it("never lets a charset parameter rescue an OOXML download", () => {
    // The asymmetry above is scoped to an actually-present charset signal. A
    // real OOXML response carries none, so the bytes survive — the regression
    // this predicate exists to prevent.
    expect(isTextLikeMimeType(XLSX)).toBe(false);
    expect(isTextLikeMimeType(`${XLSX}; boundary=x`)).toBe(false);
    // …and a server that blanket-appends a charset to every response must not
    // be able to flip an OOXML container onto the lossy text path. "an OOXML
    // container carries no charset" is a claim about upstream behaviour, not
    // an invariant we control.
    expect(isTextLikeMimeType(`${XLSX}; charset=utf-8`)).toBe(false);
    expect(isTextLikeMimeType("application/pdf; charset=utf-8")).toBe(false);
    expect(isTextLikeMimeType("image/png;charset=UTF-8")).toBe(false);
  });

  it("is case-insensitive and parameter-tolerant", () => {
    expect(isTextLikeMimeType("APPLICATION/JSON")).toBe(true);
    expect(isTextLikeMimeType("  application/json  ")).toBe(true);
    expect(isTextLikeMimeType("Image/PNG")).toBe(false);
  });

  it("classifies an absent Content-Type as binary", () => {
    // The safe default for unknown bytes is the binary path.
    expect(isTextLikeMimeType(null)).toBe(false);
    expect(isTextLikeMimeType(undefined)).toBe(false);
    expect(isTextLikeMimeType("")).toBe(false);
  });
});

/**
 * The declared media type that reaches {@link serializeFetchResponse}'s
 * sniffing step. `maybeSniffMimeType` compares it against the exact literal
 * `"application/octet-stream"` to decide whether the upstream said anything
 * useful — so the value MUST be normalized (parameters stripped, lowercased)
 * before it gets there. A third hand-rolled parser used to strip parameters
 * without lowercasing, which let `Application/Octet-Stream` masquerade as a
 * specific declared type: sniffing was skipped and the mixed-case string was
 * stored as the file's mime.
 */
describe("serializeFetchResponse declared-mime normalization", () => {
  // 8-byte PNG signature + IHDR header — enough for `file-type` to identify.
  const PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
    0x89,
  ]);

  async function serialize(contentType: string) {
    return serializeFetchResponse(
      new Response(PNG_BYTES, { headers: { "content-type": contentType } }),
      { workspace: "/nonexistent-workspace", toolCallId: "t1" },
    );
  }

  it.each([
    "application/octet-stream",
    "Application/Octet-Stream",
    "APPLICATION/OCTET-STREAM",
    "  application/octet-stream  ",
  ])("sniffs magic bytes when the upstream declares %s", async (contentType) => {
    const result = await serialize(contentType);
    expect(result.body.kind).toBe("inline");
    if (result.body.kind !== "inline") throw new Error("unreachable");
    expect(result.body.mimeType).toBe("image/png");
    expect(result.body.mimeTypeSniffed).toBe(true);
  });

  it("keeps a specific declared type and lowercases it", async () => {
    const result = await serialize("Image/JPEG");
    expect(result.body.kind).toBe("inline");
    if (result.body.kind !== "inline") throw new Error("unreachable");
    expect(result.body.mimeType).toBe("image/jpeg");
    expect(result.body.mimeTypeSniffed).toBeUndefined();
  });

  it("falls back to application/octet-stream when no Content-Type is sent", async () => {
    const result = await serializeFetchResponse(new Response(new TextEncoder().encode("hello")), {
      workspace: "/nonexistent-workspace",
      toolCallId: "t1",
    });
    expect(result.body.kind).toBe("inline");
    if (result.body.kind !== "inline") throw new Error("unreachable");
    expect(result.body.mimeType).toBe("application/octet-stream");
  });
});

describe("serializeFetchResponse: a body the credential proxy cut", () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);

  it.each([
    ["spilled past the inline limit", { maxInlineBytes: 10 }, "responses/t1.bin"],
    ["written where the caller asked", { toFile: "out/body.csv" }, "out/body.csv"],
  ])(
    "says so beside the file %s, which holds the bytes received",
    async (_, responseMode, path) => {
      const workspace = mkdtempSync(join(tmpdir(), "http-call-truncated-"));
      try {
        const serialize = (headers: Record<string, string>) =>
          serializeFetchResponse(
            new Response(bytes, { headers: { "content-type": "text/csv", ...headers } }),
            { workspace, toolCallId: "t1", responseMode },
          );
        const { body } = await serialize({ "x-truncated": "true" });
        expect(body).toMatchObject({ kind: "file", path, size: 256, truncated: true });
        expect(new Uint8Array(readFileSync(join(workspace, path)))).toEqual(bytes);
        expect((await serialize({})).body).not.toHaveProperty("truncated");
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    },
  );
});

describe("serializeFetchResponse: an error body written to a file", () => {
  const error = JSON.stringify({ error: "x".repeat(300) });
  const fileBody = async (
    init: ResponseInit,
    ctx: { streaming?: boolean; responseMode: { toFile?: string; maxInlineBytes?: number } },
  ) => {
    const workspace = mkdtempSync(join(tmpdir(), "http-call-error-"));
    try {
      const { body } = await serializeFetchResponse(new Response(error, init), {
        workspace,
        toolCallId: "t1",
        ...ctx,
      });
      if (body.kind !== "file") throw new Error(`expected a file, got ${body.kind}`);
      expect(readFileSync(join(workspace, body.path), "utf8")).toBe(error);
      return body;
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  };
  const json = { "content-type": "application/json" };

  it.each([
    ["streamed to the file asked for", { streaming: true, responseMode: { toFile: "r.json" } }],
    ["buffered to the file asked for", { responseMode: { toFile: "r.json" } }],
    ["spilled past the inline limit", { responseMode: { maxInlineBytes: 10 } }],
  ])("shows its start beside the file, %s", async (_, ctx) => {
    expect((await fileBody({ status: 422, headers: json }, ctx)).excerpt).toBe(error);
    expect(await fileBody({ status: 200, headers: json }, ctx)).not.toHaveProperty("excerpt");
    const binary = { status: 500, headers: { "content-type": "image/png" } };
    expect(await fileBody(binary, ctx)).not.toHaveProperty("excerpt");
  });
});
