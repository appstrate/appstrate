// SPDX-License-Identifier: Apache-2.0

/**
 * A local run the CLI refuses registers nothing on the instance: a run registered there is one
 * the platform shows, failed. Drives the real `src/cli.ts` in a child against a fake instance.
 */

import { describe, it, expect, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUNDLE_FORMAT_VERSION,
  bundleIntegrity,
  computeRecordEntries,
  recordIntegrity,
  serializeRecord,
  writeBundleToBuffer,
  type Bundle,
  type PackageIdentity,
} from "@appstrate/afps-runtime/bundle";

const CLI_ROOT = join(import.meta.dir, "..");

function agentBundle(prompt: string): Uint8Array {
  const name = "@acme/hello";
  const version = "1.0.0";
  const identity = `${name}@${version}` as PackageIdentity;
  const manifest = { name, version, type: "agent", schema_version: "0.1", display_name: "Hello" };
  const files = new Map<string, Uint8Array>([
    ["manifest.json", new TextEncoder().encode(JSON.stringify(manifest))],
    ["prompt.md", new TextEncoder().encode(prompt)],
  ]);
  const integrity = recordIntegrity(serializeRecord(computeRecordEntries(files)));
  const bundle: Bundle = {
    bundleFormatVersion: BUNDLE_FORMAT_VERSION,
    root: identity,
    packages: new Map([[identity, { identity, manifest, files, integrity }]]),
    integrity: bundleIntegrity(
      new Map([[identity, { path: `packages/${name}/${version}/`, integrity }]]),
    ),
  };
  return writeBundleToBuffer(bundle);
}

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

describe("appstrate run — local refusal", () => {
  it("refuses a blank prompt with no input before registering a run on the instance", async () => {
    const requests: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: (req) => {
        requests.push(`${req.method} ${new URL(req.url).pathname}`);
        return new Response("unexpected", { status: 500 });
      },
    });
    cleanup.push(() => server.stop(true));
    const home = await mkdtemp(join(tmpdir(), "appstrate-run-refusal-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    const bundlePath = join(home, "agent.afps-bundle");
    await writeFile(bundlePath, agentBundle(" \n"));

    const proc = Bun.spawn(
      [
        process.execPath,
        "src/cli.ts",
        "run",
        bundlePath,
        "--model-api",
        "anthropic-messages",
        "--model",
        "claude-test",
        "--llm-api-key",
        "sk-test",
      ],
      {
        cwd: CLI_ROOT,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
          XDG_DATA_HOME: join(home, "data"),
          APPSTRATE_NO_DUAL_INSTALL_CHECK: "1",
          NO_COLOR: "1",
          APPSTRATE_API_KEY: `apst_${"a".repeat(32)}`,
          APPSTRATE_INSTANCE: `http://127.0.0.1:${server.port}`,
          APPSTRATE_SPACE_ID: "spc_test",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    expect(stdout + stderr).toContain("prompt.md) is empty");
    expect(exitCode).not.toBe(0);
    expect(requests).toEqual([]);
  }, 30_000);
});
