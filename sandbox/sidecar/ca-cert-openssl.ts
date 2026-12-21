// SPDX-License-Identifier: Apache-2.0

/**
 * Run CA generator backed by the system `openssl` CLI.
 *
 * Implements the {@link CertGenerator} contract of
 * `@appstrate/connect/proxy-ca-planner`: an ECDSA P-256 root CA, self-signed
 * with the v3 extensions a standards-compliant verifier expects
 * (`basicConstraints CA:TRUE`, `keyUsage cRLSign,keyCertSign`,
 * `subjectKeyIdentifier=hash`). The leaves it signs are minted per upstream
 * host by `integration-cert-minter.ts`.
 *
 * Why openssl-CLI and not a pure-JS library: pulling `node-forge` (or
 * any X.509 lib) into the sidecar bundle adds ~500 KB and a wide
 * attack-surface dep. The sidecar image and the guest rootfs ship openssl.
 *
 * openssl writes the key and the certificate to a private directory (mode
 * `0700`) under {@link OpensslGeneratorOptions.workDir}, removed before the
 * generator settles, on success and on failure.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import type {
  CaGenerationOutput,
  CaGenerationRequest,
  CertGenerator,
} from "@appstrate/connect/proxy-ca-planner";
import {
  runOpenssl as runOpensslExec,
  readPem as readPemExec,
  resolveBunSpawn as resolveBunSpawnExec,
  secondsToDaysCeil,
  ecKeygenArgs,
  type OpensslSpawnFn,
  type OpensslExecError,
} from "./openssl-exec.ts";

// ─────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────

interface OpensslGeneratorOptions {
  /** Where the generator writes its temp files. Defaults to `os.tmpdir()`. */
  workDir?: string;
  /** Override the `openssl` binary path. Defaults to `"openssl"`. */
  opensslBin?: string;
  /** Injectable spawn for tests. Defaults to `Bun.spawn`. */
  spawn?: OpensslSpawnFn;
}

class OpensslCaGeneratorError extends Error {
  override readonly name = "OpensslCaGeneratorError";
  readonly code: OpensslCaErrorCode;
  readonly stderr?: string;
  constructor(code: OpensslCaErrorCode, message: string, stderr?: string) {
    super(message);
    this.code = code;
    if (stderr) this.stderr = stderr;
  }
}

type OpensslCaErrorCode =
  "OPENSSL_NOT_FOUND" | "OPENSSL_NONZERO_EXIT" | "WORKDIR_UNWRITABLE" | "PEM_NOT_PRODUCED";

// Bind the shared openssl-exec helpers (./openssl-exec.ts) to this module's
// error class so call sites stay class-agnostic.
const makeError: OpensslExecError = (code, message, stderr) =>
  new OpensslCaGeneratorError(code as OpensslCaErrorCode, message, stderr);
const runOpenssl = (spawn: OpensslSpawnFn, bin: string, args: string[]) =>
  runOpensslExec(spawn, bin, args, makeError);
const readPem = (filePath: string, label: string) => readPemExec(filePath, label, makeError);
const resolveBunSpawn = () => resolveBunSpawnExec(makeError);

/**
 * Build a {@link CertGenerator} bound to the system openssl. The returned
 * function can be passed straight to `planCaBundle({generator: …})`.
 */
export function createOpensslCertGenerator(options: OpensslGeneratorOptions = {}): CertGenerator {
  const opensslBin = options.opensslBin ?? "openssl";
  const spawn = options.spawn ?? resolveBunSpawn();
  const baseWorkDir = options.workDir ?? tmpdir();

  return async (req: CaGenerationRequest): Promise<CaGenerationOutput> => {
    const session = path.join(baseWorkDir, `afps-ca-${randomUUID()}`);
    try {
      await fs.mkdir(session, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw new OpensslCaGeneratorError(
        "WORKDIR_UNWRITABLE",
        `cannot create openssl workdir at '${session}': ${(err as Error).message}`,
      );
    }

    const caKeyPath = path.join(session, "ca.key");
    const caCertPath = path.join(session, "ca.crt");

    try {
      const days = secondsToDaysCeil(req.notAfterSeconds);

      await runOpenssl(spawn, opensslBin, ecKeygenArgs(caKeyPath));
      await runOpenssl(spawn, opensslBin, [
        "req",
        "-new",
        "-x509",
        "-nodes",
        "-key",
        caKeyPath,
        "-sha256",
        "-days",
        String(days),
        "-subj",
        `/CN=Appstrate Run CA (${req.runId})`,
        "-addext",
        "basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext",
        "keyUsage=critical,cRLSign,keyCertSign",
        "-addext",
        "subjectKeyIdentifier=hash",
        "-out",
        caCertPath,
      ]);

      const [caCertPem, caKeyPem] = await Promise.all([
        readPem(caCertPath, "caCertPem"),
        readPem(caKeyPath, "caKeyPem"),
      ]);

      return { caCertPem, caKeyPem };
    } finally {
      await fs.rm(session, { recursive: true, force: true }).catch(() => {});
    }
  };
}
