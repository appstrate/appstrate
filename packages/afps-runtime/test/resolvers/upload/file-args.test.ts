// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the file arguments of `api_call`: `{ fromFile }` becomes
 * `{ fromBytes, encoding: "base64" }` (path-safe, size-capped), every other
 * body shape passes through untouched, and `responseMode` is taken off.
 */

import { describe, it, expect } from "bun:test";
import { mkdtempSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApiCallBodyResolveError,
  resolveApiCallBody,
  resolveApiCallFileArgs,
} from "../../../src/resolvers/upload/file-args.ts";
import { localFileReader, type UploadFileReader } from "../../../src/resolvers/upload/files.ts";

function freshWorkspace(): string {
  return mkdtempSync(join(tmpdir(), "apicall-body-"));
}

function writeFile(ws: string, name: string, bytes: Uint8Array | string): void {
  writeFileSync(join(ws, name), bytes);
}

const b64 = (s: string) => Buffer.from(s).toString("base64");

describe("resolveApiCallBody", () => {
  it("passes through string / null / undefined bodies", async () => {
    const ws = freshWorkspace();
    expect(await resolveApiCallBody("hello", { files: localFileReader(ws) })).toBe("hello");
    expect(await resolveApiCallBody(null, { files: localFileReader(ws) })).toBe(null);
    expect(await resolveApiCallBody(undefined, { files: localFileReader(ws) })).toBe(undefined);
  });

  it("passes through { fromBytes } and { multipart } bodies untouched", async () => {
    const ws = freshWorkspace();
    const fromBytes = { fromBytes: b64("x"), encoding: "base64" };
    expect(await resolveApiCallBody(fromBytes, { files: localFileReader(ws) })).toEqual(fromBytes);
    const multipart = { multipart: [{ name: "f", value: "v" }] };
    expect(await resolveApiCallBody(multipart, { files: localFileReader(ws) })).toEqual(multipart);
  });

  it("resolves { fromFile } to { fromBytes, encoding }", async () => {
    const ws = freshWorkspace();
    writeFile(ws, "payload.json", '{"a":1}');
    expect(
      await resolveApiCallBody({ fromFile: "payload.json" }, { files: localFileReader(ws) }),
    ).toEqual({
      fromBytes: b64('{"a":1}'),
      encoding: "base64",
    });
  });

  it("rejects a { fromFile } body over the size cap", async () => {
    const ws = freshWorkspace();
    writeFile(ws, "big.bin", "0123456789ABCDEF"); // 16 bytes
    await expect(
      resolveApiCallBody({ fromFile: "big.bin" }, { files: localFileReader(ws), maxBytes: 8 }),
    ).rejects.toBeInstanceOf(ApiCallBodyResolveError);
  });

  it("rejects a missing file with a structured error", async () => {
    const ws = freshWorkspace();
    await expect(
      resolveApiCallBody({ fromFile: "nope.json" }, { files: localFileReader(ws) }),
    ).rejects.toBeInstanceOf(ApiCallBodyResolveError);
  });

  it("refuses a symlinked fromFile (path-safety via resolveSafeFile)", async () => {
    const ws = freshWorkspace();
    // Dangling symlink: resolveSafePath leaves it unresolved (target ENOENT),
    // so resolveSafeFile's `lstat().isSymbolicLink()` gate refuses it before
    // any read — deterministic across platforms.
    symlinkSync("/appstrate-test-nonexistent-target", join(ws, "link.txt"));
    await expect(
      resolveApiCallBody({ fromFile: "link.txt" }, { files: localFileReader(ws) }),
    ).rejects.toBeInstanceOf(ApiCallBodyResolveError);
  });

  it("refuses a fromFile that escapes the allowed roots", async () => {
    const ws = freshWorkspace();
    // Absolute path under neither the workspace nor `/tmp` (the only extra
    // allowed root) — rejected by containment regardless of existence, so
    // it is stable on Linux (`/tmp` tmpdir) and macOS (`/var/folders`).
    await expect(
      resolveApiCallBody(
        { fromFile: "/appstrate-test-nonexistent-root/secret.txt" },
        { files: localFileReader(ws) },
      ),
    ).rejects.toBeInstanceOf(ApiCallBodyResolveError);
  });
});

describe("resolveApiCallFileArgs", () => {
  /** A reader over files held in memory, as a remote workspace's port serves them. */
  const memoryReader = (files: Record<string, string>): UploadFileReader => ({
    async stat(path) {
      if (!(path in files)) throw new Error(`no file at ${path}`);
      return { size: Buffer.byteLength(files[path]!) };
    },
    async read(path, o) {
      const bytes = new TextEncoder().encode(files[path]);
      if (o?.maxBytes !== undefined && bytes.byteLength > o.maxBytes) throw new Error("too large");
      return new Blob([bytes]).stream();
    },
  });

  it("takes responseMode off and returns its toFile", async () => {
    const out = await resolveApiCallFileArgs(
      { target: "https://x.test", responseMode: { toFile: "outputs/r.json" } },
      memoryReader({}),
    );
    expect(out).toEqual({ args: { target: "https://x.test" }, responseToFile: "outputs/r.json" });
  });

  it("reads a fromFile body through the reader", async () => {
    const out = await resolveApiCallFileArgs(
      { target: "https://x.test", body: { fromFile: "in/p.json" } },
      memoryReader({ "in/p.json": "{}" }),
    );
    expect(out).toEqual({
      args: { target: "https://x.test", body: { fromBytes: b64("{}"), encoding: "base64" } },
    });
  });

  it("ends the call with an error the model can read when the body file is missing", async () => {
    const out = await resolveApiCallFileArgs(
      { target: "https://x.test", body: { fromFile: "in/none.json" } },
      memoryReader({}),
    );
    expect("error" in out && out.error).toContain("cannot read body file");
  });

  it("refuses a reader that serves more bytes than it announced", async () => {
    const lying: UploadFileReader = {
      stat: async () => ({ size: 2 }),
      read: async () => new Blob([new Uint8Array(64)]).stream(),
    };
    await expect(
      resolveApiCallBody({ fromFile: "x" }, { files: lying, maxBytes: 8 }),
    ).rejects.toBeInstanceOf(ApiCallBodyResolveError);
  });
});
