// SPDX-License-Identifier: Apache-2.0

/**
 * Process adapter — `delivery.files` materialisation (AFPS §7.6, CC-5).
 *
 * The process adapter shares the host filesystem with the integration
 * subprocess, so each file is written at its manifest-declared absolute path,
 * and a path that cannot be written refuses the spawn.
 *
 * Runs fully in-process — no Docker.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { mkdtemp, readFile, stat, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { materializeFileMountsOnHost } from "../integration-runtime-adapter-process.ts";

describe("materializeFileMountsOnHost (process adapter, CC-5)", () => {
  let scratchRoot: string;

  beforeEach(async () => {
    scratchRoot = await mkdtemp(join(tmpdir(), "appstrate-files-test-"));
  });

  it("writes files to the manifest-declared path when the parent is writable", async () => {
    const targetPath = join(scratchRoot, "creds", "client.pem");
    const certBody = "-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----";
    const content_b64 = Buffer.from(certBody, "utf8").toString("base64");

    const createdPaths = await materializeFileMountsOnHost({
      [targetPath]: { content_b64, mode: "0600" },
    });

    expect(createdPaths).toContain(targetPath);

    const onDisk = await readFile(targetPath, "utf8");
    expect(onDisk).toBe(certBody);

    const st = await stat(targetPath);
    // Lower 9 bits = mode bits. 0o600 = 0o600.
    expect(st.mode & 0o777).toBe(0o600);
    await rm(scratchRoot, { recursive: true, force: true });
  });

  // A file an earlier spawn left there is no longer the sidecar's to write into (the wrapper gave
  // it to that runner); a read-only one stands in for it here.
  it("replaces a file already at the declared path instead of writing into it", async () => {
    const targetPath = join(scratchRoot, "creds", "key.pem");
    const mount = (body: string) => ({
      [targetPath]: { content_b64: Buffer.from(body).toString("base64"), mode: "0400" },
    });
    await materializeFileMountsOnHost(mount("first"));
    const createdPaths = await materializeFileMountsOnHost(mount("second"));
    expect(createdPaths).toEqual([targetPath]);
    expect(await readFile(targetPath, "utf8")).toBe("second");
    await rm(scratchRoot, { recursive: true, force: true });
  });

  // The server reads the path its manifest declares: a file anywhere else is one it never finds.
  it("refuses a declared path it cannot write, naming it and leaving no credential behind", async () => {
    const written = join(scratchRoot, "creds", "client.pem");
    const blocker = join(scratchRoot, "not-a-directory");
    await writeFile(blocker, "");
    const unwritable = join(blocker, "client.key");
    const entry = { content_b64: Buffer.from("secret").toString("base64"), mode: "0400" };

    await expect(
      materializeFileMountsOnHost({ [written]: entry, [unwritable]: entry }),
    ).rejects.toThrow(`delivery.files path "${unwritable}" cannot be written`);

    expect(await stat(written).catch(() => null)).toBeNull();
    await rm(scratchRoot, { recursive: true, force: true });
  });

  it("decodes base64 bytes losslessly for binary content", async () => {
    const targetPath = join(scratchRoot, "binary.bin");
    // Deliberately non-UTF-8 bytes (0x00-0xff round-trip).
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;
    const content_b64 = Buffer.from(bytes).toString("base64");

    const createdPaths = await materializeFileMountsOnHost({
      [targetPath]: { content_b64, mode: "0400" },
    });
    expect(createdPaths).toContain(targetPath);

    const onDisk = await readFile(targetPath);
    expect(onDisk.length).toBe(256);
    for (let i = 0; i < 256; i++) expect(onDisk[i]).toBe(i);
    await rm(scratchRoot, { recursive: true, force: true });
  });
});
