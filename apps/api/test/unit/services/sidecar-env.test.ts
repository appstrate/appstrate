// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type { SidecarLaunchSpec } from "@appstrate/core/sidecar-types";
import { applySpecToSidecarEnv } from "../../../src/services/orchestrator/sidecar-env.ts";

describe("applySpecToSidecarEnv", () => {
  it("applies identical spec-driven env from the same spec into different base envs", () => {
    const spec: SidecarLaunchSpec = {
      runToken: "rt_test",
      proxyUrl: "http://proxy.local:8080",
      modelContextWindow: 200_000,
      modelMaxTokens: 8_192,
      integrations: [{ id: "gmail" } as never],
    };

    // Mirror the two backends' distinct base envs (docker, firecracker).
    const dockerEnv: Record<string, string> = { PORT: "8080", RUN_ID: "run_1" };
    const guestEnv: Record<string, string> = {
      PORT: "8080",
      INTEGRATION_RUNTIME_ADAPTER: "process",
    };

    applySpecToSidecarEnv(spec, dockerEnv);
    applySpecToSidecarEnv(spec, guestEnv);

    // The spec-driven keys must be byte-identical across both targets.
    const specKeys = [
      "PROXY_URL",
      "MODEL_CONTEXT_WINDOW",
      "MODEL_MAX_TOKENS",
      "INTEGRATIONS_TO_SPAWN_JSON",
    ];
    for (const key of specKeys) {
      expect(dockerEnv[key]).toBe(guestEnv[key]);
    }

    expect(dockerEnv.PROXY_URL).toBe("http://proxy.local:8080");
    expect(dockerEnv.MODEL_CONTEXT_WINDOW).toBe("200000");
    expect(dockerEnv.MODEL_MAX_TOKENS).toBe("8192");

    // Base-env keys are left untouched (backend-local responsibility).
    expect(dockerEnv.RUN_ID).toBe("run_1");
    expect(guestEnv.INTEGRATION_RUNTIME_ADAPTER).toBe("process");
  });

  it("omits keys for absent optional fields", () => {
    const spec: SidecarLaunchSpec = { runToken: "rt_test" };
    const env: Record<string, string> = {};
    applySpecToSidecarEnv(spec, env);

    expect(env.PROXY_URL).toBeUndefined();
    expect(env.INTEGRATIONS_TO_SPAWN_JSON).toBeUndefined();
    expect(env.CONNECT_LOGIN_JSON).toBeUndefined();
    expect(env.CONNECT_RESULT_KEY).toBeUndefined();
    expect(env.SIDECAR_WORKSPACE_JSON).toBeUndefined();
    expect(env.SIDECAR_RUNNER_RESOURCES_JSON).toBeUndefined();
    expect(env.SIDECAR_NAMESPACES).toBeUndefined();
    expect(env.SIDECAR_MAX_LIFETIME_SECONDS).toBeUndefined();
  });

  it("serialises the workspace, the run size and the namespace mode under the sidecar's names", () => {
    const spec: SidecarLaunchSpec = {
      runToken: "rt_test",
      workspace: { kind: "docker-archive", container: "c1", volume: "v1", root: "/workspace" },
      runnerResources: { memoryBytes: 1024, nanoCpus: 500_000_000 },
      namespaces: "given",
    };
    const env: Record<string, string> = {};
    applySpecToSidecarEnv(spec, env);

    expect(JSON.parse(env.SIDECAR_WORKSPACE_JSON!)).toEqual(spec.workspace);
    expect(JSON.parse(env.SIDECAR_RUNNER_RESOURCES_JSON!)).toEqual(spec.runnerResources);
    expect(env.SIDECAR_NAMESPACES).toBe("given");
  });

  it("serialises the lifetime as whole seconds", () => {
    const env: Record<string, string> = {};
    applySpecToSidecarEnv({ runToken: "rt_test", maxLifetimeSeconds: 4200 }, env);
    expect(env.SIDECAR_MAX_LIFETIME_SECONDS).toBe("4200");
  });
});
