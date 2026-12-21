// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * Cross-path parity: the platform container, `appstrate run`, and any
 * external runner that re-uses `buildPlatformPromptInputs` all
 * converge on `renderPlatformPrompt(buildPlatformPromptInputs(bundle,
 * context, overrides))`. For the SAME bundle + context, the resulting
 * prompt must match across paths modulo a short, well-defined set of
 * platform-specific fields.
 *
 * Platform-specific divergences (by design):
 *   - `platformName`: "Appstrate" / "Appstrate CLI" / caller-defined
 *   - `## Files` section: only the platform has DB-backed uploads, and
 *     they are the task's: the system prompts match outright
 *
 * Anything else that diverges is a regression. A new contributor who
 * adds a section to `renderPlatformPrompt` without threading it through
 * `buildPlatformPromptInputs` will trip this test.
 */

import { describe, it, expect } from "bun:test";
import { buildPlatformPromptInputs } from "../../src/bundle/platform-prompt-inputs.ts";
import { renderPlatformPrompt, type PlatformPrompt } from "../../src/bundle/platform-prompt.ts";
import type { Bundle, BundlePackage, PackageIdentity } from "../../src/bundle/types.ts";
import type { ExecutionContext } from "../../src/types/execution-context.ts";

function pkg(
  identity: PackageIdentity,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): BundlePackage {
  const fileMap = new Map<string, Uint8Array>();
  fileMap.set("manifest.json", new TextEncoder().encode(JSON.stringify(manifest)));
  for (const [p, c] of Object.entries(files)) {
    fileMap.set(p, new TextEncoder().encode(c));
  }
  return { identity, manifest, files: fileMap, integrity: "sha256-stub" };
}

function makeFixtureBundle(): Bundle {
  const root = pkg(
    "@fixture/agent@1.0.0",
    {
      name: "@fixture/agent",
      version: "1.0.0",
      type: "agent",
      schema_version: "0.1",
      timeout: 120,
      dependencies: { integrations: { "@fixture/crm": "^1.0.0" } },
      input: {
        schema: {
          properties: {
            query: { type: "string", description: "The question" },
            verbose: { type: "boolean" },
          },
          required: ["query"],
        },
      },
      output: {
        schema: {
          properties: { answer: { type: "string", description: "The result" } },
          required: ["answer"],
        },
      },
    },
    { "prompt.md": "Answer the user's question." },
  );
  const mcp = pkg(
    "@fixture/search@1.0.0",
    {
      name: "@fixture/search",
      version: "1.0.0",
      type: "integration",
      schema_version: "0.1",
      source: {
        kind: "local",
        server: {
          type: "node",
          entry_point: "server/index.js",
          mcp_config: { command: "node", args: ["server/index.js"] },
        },
      },
    },
    { "server/index.js": "//" },
  );
  const skill = pkg("@fixture/writing@1.0.0", {
    name: "writing",
    type: "skill",
    description: "Write clear prose",
  });

  const integration = pkg(
    "@fixture/crm@1.0.0",
    { name: "@fixture/crm", type: "integration", description: "Customer records" },
    { "INTEGRATION.md": "# CRM API" },
  );

  const packages = new Map<PackageIdentity, BundlePackage>();
  for (const p of [root, mcp, skill, integration]) packages.set(p.identity, p);
  return {
    bundleFormatVersion: "1.0",
    root: root.identity,
    packages,
    integrity: "sha256-stub",
  };
}

function makeContext(): ExecutionContext {
  return {
    runId: "run_parity",
    input: { query: "what is the answer", verbose: true },
    memories: [{ content: "Last run found something useful.", createdAt: 0 }],
    checkpoint: { turn: 3 },
  };
}

/**
 * Canonicalize a rendered prompt by stripping path-specific lines and
 * sections so the cross-path residue can be compared.
 */
function canonicalize(prompt: string): string {
  return (
    prompt
      // normalize the platform identity line
      .replace(/running on the [^\n]* platform\./g, "running on the <PLATFORM> platform.")
      // strip the `## Files` section (platform-only, DB-backed)
      .replace(/## Files\n[\s\S]*?(?=\n## |\n---|$)/g, "")
      // collapse repeated blank lines left by section removal
      .replace(/\n{3,}/g, "\n\n")
  );
}

/** A run's whole model input: its system prompt, then its task. */
function whole(prompt: PlatformPrompt): string {
  return `${prompt.systemPrompt}\n${prompt.task}`;
}

describe("cross-path prompt parity", () => {
  const bundle = makeFixtureBundle();
  const context = makeContext();
  // Every host passes the ids it started (platform: spawned, CLI: wired).
  const availableIntegrationIds = new Set(["@fixture/crm"]);

  const platformPromptParts = renderPlatformPrompt(
    buildPlatformPromptInputs(bundle, context, {
      platformName: "Appstrate",
      availableIntegrationIds,
      resourceReadTool: "read_resource",
      // Platform-specific: DB-backed uploads.
      uploads: [
        { name: "brief.pdf", path: "./files/brief.pdf", size: 12345, type: "application/pdf" },
      ],
    }),
  );

  const externalRunPromptParts = renderPlatformPrompt(
    buildPlatformPromptInputs(bundle, context, {
      platformName: "External Runner",
      availableIntegrationIds,
      resourceReadTool: "read_resource",
    }),
  );

  const appstrateRunPromptParts = renderPlatformPrompt(
    buildPlatformPromptInputs(bundle, context, {
      platformName: "Appstrate CLI",
      availableIntegrationIds,
      resourceReadTool: "read_resource",
    }),
  );

  const platformPrompt = whole(platformPromptParts);
  const externalRunPrompt = whole(externalRunPromptParts);
  const appstrateRunPrompt = whole(appstrateRunPromptParts);

  it("all three paths render every bundle-derived section", () => {
    for (const prompt of [platformPrompt, externalRunPrompt, appstrateRunPrompt]) {
      expect(prompt).toContain("## System");
      expect(prompt).toContain("### Environment");
      // Tools are advertised via MCP tools/list, never listed in the prompt.
      expect(prompt).not.toContain("### Tools");
      expect(prompt).not.toContain("**search**: Search the web");
      // Skills are announced by Pi from SKILL.md, never by this prompt.
      expect(prompt).not.toContain("### Skills");
      expect(prompt).not.toContain("Write clear prose");
      expect(prompt).toContain("<name>@fixture/crm</name>");
      expect(prompt).toContain("<location>integration://@fixture/crm/INTEGRATION.md</location>");
      expect(prompt).not.toContain("# CRM API");
      expect(prompt).toContain("## User Input");
      expect(prompt).toContain("**query**");
      expect(prompt).toContain("**verbose**");
      expect(prompt).not.toContain("## Configuration");
      expect(prompt).toContain("## Checkpoint");
      expect(prompt).toContain("## Memory");
      expect(prompt).toContain("## Output Format");
      expect(prompt).toContain("Answer the user's question.");
      expect(prompt).toContain("**Timeout**: You have 120 seconds");
    }
  });

  it("OUTPUT_SCHEMA propagation is consistent across paths", () => {
    // All three prompts surface the full output schema in the tail
    // `## Output Format` section — the belt-and-suspenders against
    // weaker models that ignore tool-level required fields.
    for (const prompt of [platformPrompt, externalRunPrompt, appstrateRunPrompt]) {
      expect(prompt).toContain('"answer"');
      expect(prompt).toContain('"required"');
    }
  });

  it("external and appstrate CLI paths produce IDENTICAL prompts modulo platformName", () => {
    expect(canonicalize(externalRunPrompt)).toEqual(canonicalize(appstrateRunPrompt));
  });

  it("platform prompt matches CLI prompts modulo the documented divergences", () => {
    // Platform: includes the Files section. Canonicalize strips that
    // platform-only section so the residue must match the CLI render
    // byte-for-byte.
    expect(canonicalize(platformPrompt)).toEqual(canonicalize(externalRunPrompt));
  });

  it("platform and CLI system prompts match outright modulo platformName", () => {
    expect(canonicalize(platformPromptParts.systemPrompt)).toEqual(
      canonicalize(externalRunPromptParts.systemPrompt),
    );
  });

  it("no prompt path emits a Connected Providers section", () => {
    // The provider prompt dimension is fully removed — outbound API
    // access is surfaced via integration MCP tools, not the prompt.
    for (const prompt of [platformPrompt, externalRunPrompt, appstrateRunPrompt]) {
      expect(prompt).not.toContain("## Connected Providers");
      expect(prompt).not.toContain("provider_call");
    }
  });

  it("only the platform path emits the Files section", () => {
    expect(platformPrompt).toContain("## Files");
    expect(platformPrompt).toContain("**brief.pdf**");
    expect(externalRunPrompt).not.toContain("## Files");
    expect(appstrateRunPrompt).not.toContain("## Files");
  });

  it("no prompt path mentions the sidecar URL (zero-knowledge invariant)", () => {
    for (const prompt of [platformPrompt, externalRunPrompt, appstrateRunPrompt]) {
      expect(prompt).not.toContain("$SIDECAR_URL");
      expect(prompt).not.toContain("## Run History");
    }
  });
});
