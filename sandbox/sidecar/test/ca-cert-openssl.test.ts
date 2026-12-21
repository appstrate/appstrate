// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end tests for the openssl-backed run CA generator, against the real
 * `openssl` binary (the runtime ships it on Linux + Mac dev hosts; CI must too).
 * That the per-host leaves chain to this CA is `integration-cert-minter.test.ts`'s.
 */

import { describe, it, expect } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { createOpensslCertGenerator } from "../ca-cert-openssl.ts";

async function opensslAvailable(): Promise<boolean> {
  try {
    const proc = (
      globalThis as unknown as {
        Bun?: { spawn: (args: string[], opts: object) => { exited: Promise<number> } };
      }
    ).Bun?.spawn(["openssl", "version"], { stdout: "pipe", stderr: "pipe" });
    if (!proc) return false;
    const code = await proc.exited;
    return code === 0;
  } catch {
    return false;
  }
}

// Top-level await — Bun supports it in test files. This way `describe`
// can pick the right `it` variant *before* the test tree is registered.
const HAS_OPENSSL = await opensslAvailable();
if (!HAS_OPENSSL) {
  console.warn("[ca-cert-openssl] openssl not present — subprocess tests will be skipped");
}
const runIfOpenssl: typeof it = HAS_OPENSSL ? it : (it.skip as unknown as typeof it);

async function genCa() {
  const workDir = path.join(tmpdir(), `afps-ca-test-${randomUUID()}`);
  await fs.mkdir(workDir, { recursive: true });
  const pems = await createOpensslCertGenerator({ workDir })({
    runId: "run-test",
    notAfterSeconds: 3600,
  });
  return { pems, workDir };
}

async function opensslDump(pem: string): Promise<string> {
  const file = path.join(tmpdir(), `afps-dump-${randomUUID()}.pem`);
  await fs.writeFile(file, pem, "utf-8");
  try {
    const proc = (
      globalThis as unknown as {
        Bun?: {
          spawn: (
            args: string[],
            opts: object,
          ) => { exited: Promise<number>; stdout: ReadableStream<Uint8Array> };
        };
      }
    ).Bun?.spawn(["openssl", "x509", "-in", file, "-noout", "-text"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    if (!proc) throw new Error("openssl missing");
    const chunks: Uint8Array[] = [];
    const reader = proc.stdout.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    await proc.exited;
    const total = chunks.reduce((n, c) => n + c.byteLength, 0);
    const all = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      all.set(c, off);
      off += c.byteLength;
    }
    return new TextDecoder().decode(all);
  } finally {
    await fs.rm(file, { force: true }).catch(() => {});
  }
}

describe("createOpensslCertGenerator", () => {
  runIfOpenssl("emits an ECDSA P-256 CA certificate and its key", async () => {
    const { pems } = await genCa();
    expect(pems.caKeyPem).toMatch(/-----BEGIN PRIVATE KEY-----/);
    const dump = await opensslDump(pems.caCertPem);
    // An RSA key is a prime search, too slow for the boot critical path.
    expect(dump).toMatch(/Public Key Algorithm: id-ecPublicKey/);
    expect(dump).toMatch(/prime256v1|P-256/);
    expect(dump).toMatch(/Subject: CN\s*=\s*Appstrate Run CA \(run-test\)/);
  });

  runIfOpenssl("signs certificates only, and no intermediate CA", async () => {
    const { pems } = await genCa();
    const dump = await opensslDump(pems.caCertPem);
    expect(dump).toMatch(/X509v3 Basic Constraints: critical\s+CA:TRUE, pathlen:0/);
    expect(dump).toMatch(/X509v3 Key Usage: critical\s+Certificate Sign, CRL Sign/);
    expect(dump).toMatch(/X509v3 Subject Key Identifier/);
  });

  runIfOpenssl("leaves neither the key nor the certificate in the work directory", async () => {
    const { workDir } = await genCa();
    expect(await fs.readdir(workDir)).toEqual([]);
    await fs.rm(workDir, { recursive: true, force: true });
  });

  it("leaves nothing in the work directory when openssl fails", async () => {
    const workDir = path.join(tmpdir(), `afps-ca-test-${randomUUID()}`);
    await fs.mkdir(workDir, { recursive: true });
    const generate = createOpensslCertGenerator({ workDir, opensslBin: "/nonexistent/openssl" });
    await expect(generate({ runId: "r", notAfterSeconds: 60 })).rejects.toMatchObject({
      code: "OPENSSL_NOT_FOUND",
    });
    expect(await fs.readdir(workDir)).toEqual([]);
    await fs.rm(workDir, { recursive: true, force: true });
  });
});
