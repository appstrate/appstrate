// SPDX-License-Identifier: Apache-2.0

/**
 * Credential classification coverage (prod-gaps B5, SEC).
 *
 * The MMDS broker (credential-split.ts) moves KNOWN-SECRET sidecar env
 * keys off the at-rest config drive. The failure mode this test guards
 * against: someone adds a new secret-bearing key to the sidecar env
 * builders (services/orchestrator/sidecar-env.ts) and forgets to classify
 * it in SIDECAR_SECRET_KEYS — the secret then lands on the config drive at
 * rest, silently.
 *
 * Mechanism: build the sidecar env through the engine's own builder, the
 * one production calls, from a launch spec with every member set
 * (`Required<SidecarLaunchSpec>`: a new member of the spec fails the
 * typecheck until it is set here) and with every operator key the engine
 * forwards set in its environment. FAIL if any emitted key is neither a
 * known secret nor explicitly classified non-secret below. Adding an env
 * key to the builders forces the author to make a conscious decision.
 *
 * `SidecarLaunchSpec` is a TypeScript interface with no runtime schema
 * (the daemon's wire schema pins `runToken` only and passes the rest
 * through), so its completeness is held by the type, not by a key list.
 */

import { describe, it, expect } from "bun:test";
import type { SidecarLaunchSpec, IntegrationSpawnSpec } from "@appstrate/core/sidecar-types";
import { SIDECAR_OPERATOR_ENV_KEYS } from "@appstrate/runner-pi";
import { SIDECAR_SECRET_KEYS } from "../../credential-split.ts";
import { FirecrackerOrchestrator } from "../../orchestrator.ts";

/**
 * Every sidecar env key the builders can emit that is NOT a secret.
 * Each entry needs a rationale — if you can't write one, the key is a
 * secret and belongs in SIDECAR_SECRET_KEYS instead.
 */
const CLASSIFIED_NON_SECRET: readonly string[] = [
  // Listen port — plain configuration.
  "PORT",
  // Run identifier — an opaque id, not a credential.
  "RUN_ID",
  // Platform base URL — reachable-address configuration, no credential.
  "PLATFORM_API_URL",
  // Workspace handle (volume name / host path) — resource locator, no credential.
  "WORKSPACE_HANDLE_JSON",
  // Model context window — a number, plain configuration.
  "MODEL_CONTEXT_WINDOW",
  // Model max tokens — a number, plain configuration.
  "MODEL_MAX_TOKENS",
  // Integration runtime adapter selector (docker/process) — layered by each
  // orchestrator after the base build; plain configuration.
  "INTEGRATION_RUNTIME_ADAPTER",
  // Operator knobs forwarded from the daemon's environment
  // (SIDECAR_OPERATOR_ENV_KEYS): the envelope cap and token budgets are
  // numbers; the runner image refs are public image names; the MCP tool
  // timeout is a number; the log level is a word.
  "SIDECAR_MAX_MCP_ENVELOPE_BYTES",
  "RUNNER_IMAGE_NODE",
  "RUNNER_IMAGE_BUN",
  "RUNNER_IMAGE_PYTHON",
  "RUNNER_IMAGE_UV",
  "RUNNER_IMAGE_BINARY",
  "APPSTRATE_MCP_TOOL_TIMEOUT_MS",
  "LOG_LEVEL",
  "SIDECAR_INLINE_TOOL_OUTPUT_TOKENS",
  "SIDECAR_RUN_TOOL_OUTPUT_BUDGET_TOKENS",
  // Operator-trusted internal egress hostnames (comma list, forwarded from the
  // platform's EGRESS_ALLOW_INTERNAL_HOSTS) — network policy, no credential.
  "EGRESS_ALLOW_INTERNAL_HOSTS",
  // Where the workspace gateway reaches the workspace — a path, no credential.
  "SIDECAR_WORKSPACE_JSON",
  // Namespace allocation mode — a literal, plain configuration.
  "SIDECAR_NAMESPACES",
  // The sidecar's lifetime deadline — a number, plain configuration.
  "SIDECAR_MAX_LIFETIME_SECONDS",
];

/** Minimal but structurally valid integration spawn spec. */
const integrationSpec: IntegrationSpawnSpec = {
  integrationId: "@appstrate/gmail",
  namespace: "gmail",
  connection: { id: "11111111-1111-4111-8111-111111111111", label: "Perso", accountId: null },
  sourceKind: "none",
  manifest: { name: "@appstrate/gmail", version: "1.0.0" },
  // Live credentials ride here in production — exactly why the enclosing
  // INTEGRATIONS_TO_SPAWN_JSON key is classified secret.
  spawnEnv: { GMAIL_TOKEN: "secret" },
};

/** A launch spec with every member set — the type refuses one left out. */
const fullSpec: Required<SidecarLaunchSpec> = {
  runToken: "run-token",
  sidecarAuthToken: "sidecar-auth-token",
  proxyUrl: "http://user:pass@proxy.example:8080",
  modelContextWindow: 200_000,
  modelMaxTokens: 8_192,
  integrations: [integrationSpec],
  connectLoginSpec: integrationSpec,
  connectResultKey: "connect-result-key",
  workspace: { kind: "local", root: "/workspace" },
  runnerResources: { memoryBytes: 1_073_741_824, nanoCpus: 1_000_000_000 },
  namespaces: "given",
  maxLifetimeSeconds: 600,
};

/**
 * A value for every key the engine reads from its environment into the
 * sidecar's: every operator key (a positive integer passes the numeric
 * filter) and the internal-egress host list.
 */
const FORWARDED_ENV: Record<string, string> = {
  ...Object.fromEntries(SIDECAR_OPERATOR_ENV_KEYS.map((key) => [key, "1"])),
  EGRESS_ALLOW_INTERNAL_HOSTS: "llm.internal",
};

/** The keys of the sidecar env the engine builds for a start carrying `spec`. */
function emittedKeys(spec: SidecarLaunchSpec): string[] {
  const saved = Object.fromEntries(Object.keys(FORWARDED_ENV).map((k) => [k, process.env[k]]));
  Object.assign(process.env, FORWARDED_ENV);
  try {
    const orch = new FirecrackerOrchestrator({ platformApiUrl: "http://10.0.0.1:3000" });
    const build = Reflect.get(orch, "buildSidecarEnv") as (
      this: FirecrackerOrchestrator,
      spec: unknown,
    ) => Record<string, string>;
    return Object.keys(
      build.call(orch, {
        id: "run_test",
        sidecar: spec,
        workspace: true,
        resources: null,
        maxLifetimeSeconds: 600,
      }),
    );
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("sidecar env key classification (MMDS broker coverage)", () => {
  const allEmitted = new Set<string>(emittedKeys(fullSpec));

  it("classifies every emitted sidecar env key as secret or explicitly non-secret", () => {
    const classified = new Set([...SIDECAR_SECRET_KEYS, ...CLASSIFIED_NON_SECRET]);
    const offending = [...allEmitted].filter((key) => !classified.has(key));
    if (offending.length > 0) {
      throw new Error(
        `new sidecar env key(s) ${offending.join(", ")} are unclassified — add each to ` +
          `SIDECAR_SECRET_KEYS in credential-split.ts if it can carry a secret, else to ` +
          `CLASSIFIED_NON_SECRET here, with rationale`,
      );
    }
    expect(offending).toEqual([]);
  });

  it("has no dead CLASSIFIED_NON_SECRET entries (every entry is actually emittable)", () => {
    const dead = CLASSIFIED_NON_SECRET.filter((key) => !allEmitted.has(key));
    expect(dead).toEqual([]);
  });

  it("keeps every SIDECAR_SECRET_KEYS entry emittable by the builders (no dead/renamed secrets)", () => {
    // A secret key the builders can no longer emit means the broker list
    // drifted from the env builders (rename without updating the split).
    const dead = SIDECAR_SECRET_KEYS.filter((key) => !allEmitted.has(key));
    expect(dead).toEqual([]);
    // Pin the exact expected set so a silent shrink is also caught.
    expect([...SIDECAR_SECRET_KEYS].sort()).toEqual([
      "CONNECT_LOGIN_JSON",
      "CONNECT_RESULT_KEY",
      "INTEGRATIONS_TO_SPAWN_JSON",
      "PROXY_URL",
      "RUN_TOKEN",
      "SIDECAR_AUTH_TOKEN",
    ]);
  });
});
