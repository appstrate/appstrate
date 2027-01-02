// SPDX-License-Identifier: Apache-2.0

/** Drives the real `src/cli.ts run <bundle>` in a child, against a fake instance. */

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

const CLI_ROOT = join(import.meta.dir, "../..");

interface PackageManifest extends Record<string, unknown> {
  name: string;
  version: string;
}

/** The bytes of a `.afps-bundle`: an agent with its prompt, and the integrations it declares. */
export function agentBundle(
  agent: PackageManifest,
  prompt: string,
  integrations: readonly PackageManifest[] = [],
): Uint8Array {
  const pkg = (manifest: PackageManifest, docs: Record<string, string> = {}) => {
    const identity = `${manifest.name}@${manifest.version}` as PackageIdentity;
    const files = new Map<string, Uint8Array>(
      Object.entries({ "manifest.json": JSON.stringify(manifest), ...docs }).map(([path, text]) => [
        path,
        new TextEncoder().encode(text),
      ]),
    );
    const integrity = recordIntegrity(serializeRecord(computeRecordEntries(files)));
    return { identity, manifest, files, integrity };
  };
  const root = pkg(agent, { "prompt.md": prompt });
  const packages = [root, ...integrations.map((manifest) => pkg(manifest))];
  const bundle: Bundle = {
    bundleFormatVersion: BUNDLE_FORMAT_VERSION,
    root: root.identity,
    packages: new Map(packages.map((entry) => [entry.identity, entry])),
    integrity: bundleIntegrity(
      new Map(
        packages.map(({ identity, manifest, integrity }) => [
          identity,
          { path: `packages/${manifest.name}/${manifest.version}/`, integrity },
        ]),
      ),
    ),
  };
  return writeBundleToBuffer(bundle);
}

/** What an instance at `origin` answers the registration of a local run. */
export function registeredRun(origin: string) {
  const run = `${origin}/api/runs/run_1`;
  return {
    id: "run_1",
    url: `${run}/events`,
    finalize_url: `${run}/events/finalize`,
    mcp_url: `${run}/mcp`,
    heartbeat_url: `${run}/events/heartbeat`,
    secret: "run-secret",
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    warnings: [],
  };
}

/**
 * A run that brings its own key, its model served at `origin`: Gemini, whose SDK reads its address
 * in the env. It is asked at `:streamGenerateContent`.
 */
export const geminiAt = (origin: string) => ({
  args: [
    ...["--model-source", "env", "--llm-api-key", "test-key"],
    ...["--model-api", "google-generative-ai", "--model", "gemini-test"],
  ],
  env: { GOOGLE_GEMINI_BASE_URL: origin },
});

/** Runs `bundle` to its end with an API key of the instance at `instance`. */
export async function runLocalBundle(
  bundle: Uint8Array,
  {
    instance,
    args,
    env = {},
  }: { instance: string; args: readonly string[]; env?: Record<string, string> },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const home = await mkdtemp(join(tmpdir(), "appstrate-local-run-"));
  try {
    const bundlePath = join(home, "agent.afps-bundle");
    await writeFile(bundlePath, bundle);
    const proc = Bun.spawn([process.execPath, "src/cli.ts", "run", bundlePath, ...args], {
      cwd: CLI_ROOT,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_DATA_HOME: join(home, "data"),
        APPSTRATE_NO_DUAL_INSTALL_CHECK: "1",
        NO_COLOR: "1",
        APPSTRATE_API_KEY: `apst_${"a".repeat(32)}`,
        APPSTRATE_INSTANCE: instance,
        APPSTRATE_SPACE_ID: "spc_test",
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
