// SPDX-License-Identifier: Apache-2.0

/**
 * `appstrate run --model-source preset` lists the instance's presets with the
 * credential of the run itself: an API key needs no profile, a profile its token.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _buildResolverInputsForTesting } from "../src/commands/run.ts";
import { resolvePresetModel } from "../src/commands/run/model.ts";
import type { RemoteResolverInputs } from "../src/commands/run/resolver.ts";
import { ApiError } from "../src/lib/api.ts";
import {
  installFakeKeyring,
  seedLoggedInProfile,
  useTempConfigHome,
} from "./helpers/auth-fixture.ts";
import { runCliWithEnv, runIsolated } from "./helpers/isolated-process.ts";

const API_KEY = `apst_${"a".repeat(32)}`;
const ENV_KEYS = [
  "APPSTRATE_API_KEY",
  "APPSTRATE_INSTANCE",
  "APPSTRATE_SPACE_ID",
  "APPSTRATE_ORG_ID",
] as const;

const PRESET = {
  id: "preset_1",
  label: "Preset",
  apiShape: "openai-completions",
  enabled: true,
  is_default: false,
  needs_reconnection: false,
  source: "custom",
  providerId: "openai",
  pi_provider: "openai",
  pi_dialect: null,
};

interface Seen {
  path: string;
  authorization: string | null;
  orgId: string | null;
}

/** A fake instance: it serves the presets and answers 404 to everything else. */
function fakeInstance(models: () => Response) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const path = new URL(req.url).pathname;
      seen.push({
        path,
        authorization: req.headers.get("Authorization"),
        orgId: req.headers.get("X-Org-Id"),
      });
      if (path === "/api/models") return models();
      return Response.json({ code: "not_found", detail: "Not found" }, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
}

const listing = () => Response.json({ object: "list", data: [PRESET], hasMore: false });

let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.reverse()) await step();
  cleanup = [];
});

describe("appstrate run --model-source preset — with an API key and no profile", () => {
  it("resolves the preset with the key, then goes on to the bundle", async () => {
    const instance = fakeInstance(listing);
    cleanup.push(instance.stop);
    const home = await mkdtemp(join(tmpdir(), "appstrate-run-preset-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));

    // No `--model-source`: `preset` is the default of a package id run with `--local`.
    const { stdout, stderr } = await runCliWithEnv(
      home,
      {
        APPSTRATE_API_KEY: API_KEY,
        APPSTRATE_INSTANCE: instance.url,
        APPSTRATE_SPACE_ID: "spc_test",
      },
      "run",
      "@acme/hello",
      "--local",
      "--model",
      PRESET.id,
    );

    // No `APPSTRATE_ORG_ID`, no `X-Org-Id`: the key pins its org.
    const credential = { authorization: `Bearer ${API_KEY}`, orgId: null };
    expect(instance.seen).toEqual([
      { path: "/api/spaces/spc_test/packages/@acme/hello/run-config", ...credential },
      { path: "/api/models", ...credential },
      // The bundle is fetched only once the model is resolved.
      { path: "/api/agents/@acme/hello/bundle", ...credential },
    ]);
    expect(stdout + stderr).toContain("Package @acme/hello not found");
  }, 30_000);
});

describe("appstrate run --model-source preset — with a profile", () => {
  it("refuses one with no organization pinned before listing the presets", async () => {
    const instance = fakeInstance(listing);
    cleanup.push(instance.stop);
    const home = await mkdtemp(join(tmpdir(), "appstrate-run-preset-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));

    // In a child: the refusal exits the process. The keyring is the fixture's.
    const { stdout, stderr, exitCode } = await runIsolated(`
      process.env.XDG_CONFIG_HOME = ${JSON.stringify(join(home, "config"))};
      for (const key of ${JSON.stringify(ENV_KEYS)}) delete process.env[key];
      const { installFakeKeyring, seedLoggedInProfile } = await import("./test/helpers/auth-fixture.ts");
      const { runCommand } = await import("./src/commands/run.ts");
      installFakeKeyring();
      await seedLoggedInProfile("default", { instance: ${JSON.stringify(instance.url)}, spaceId: "spc_1" });
      await runCommand({ bundle: "@acme/hello", local: true, modelSource: "preset", noInherit: true });
    `);

    expect(stdout + stderr).toContain("requires a profile with an organization pinned");
    expect(exitCode).toBe(1);
    expect(instance.seen).toEqual([]);
  }, 30_000);
});

describe("resolvePresetModel — listing the presets over HTTP", () => {
  const configHome = useTempConfigHome("appstrate-cli-run-preset-");

  beforeEach(async () => {
    const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
    for (const key of ENV_KEYS) delete process.env[key];
    cleanup.push(() => {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    await configHome.setup();
    cleanup.push(configHome.teardown);
    cleanup.push(installFakeKeyring().restore);
  });

  it("lists them with the profile's token when the run authenticates with a profile", async () => {
    const instance = fakeInstance(listing);
    cleanup.push(instance.stop);
    await seedLoggedInProfile("default", {
      instance: instance.url,
      orgId: "org_1",
      spaceId: "spc_1",
    });

    const { bearerToken, orgId, ...inputs } = (await _buildResolverInputsForTesting("remote", {
      bundle: "@acme/hello",
    })) as RemoteResolverInputs;
    const { model } = await resolvePresetModel({
      instance: inputs.instance,
      bearerToken,
      orgId,
      modelId: PRESET.id,
    });

    expect(model.id).toBe(PRESET.id);
    expect(instance.seen).toEqual([
      { path: "/api/models", authorization: "Bearer tok-abc", orgId: "org_1" },
    ]);
  });

  it("reports the instance's reason when the key may not list them", async () => {
    const detail = "Insufficient permissions: models:read required";
    const instance = fakeInstance(() =>
      Response.json({ code: "forbidden", detail }, { status: 403 }),
    );
    cleanup.push(instance.stop);

    const refusal = await resolvePresetModel({
      instance: instance.url,
      bearerToken: API_KEY,
      orgId: "org_1",
      modelId: PRESET.id,
    }).catch((err: unknown) => err);

    expect(refusal).toBeInstanceOf(ApiError);
    expect(refusal).toMatchObject({ status: 403, message: detail });
  });
});
