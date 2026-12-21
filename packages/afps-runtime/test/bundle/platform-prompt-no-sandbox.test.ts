// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The prompt of a run without a sandbox, and the bundle documents it points at. The sandbox
 * prompt is pinned byte for byte by `platform-prompt.test.ts` and the parity test; this file
 * proves the other mode and that the two differ only where they must.
 */

import { describe, it, expect } from "bun:test";
import { buildPlatformPromptInputs } from "../../src/bundle/platform-prompt-inputs.ts";
import { renderPlatformPrompt } from "../../src/bundle/platform-prompt.ts";
import { readBundleResource } from "../../src/bundle/bundle-resources.ts";
import type { Bundle, BundlePackage, PackageIdentity } from "../../src/bundle/types.ts";

function pkg(
  identity: PackageIdentity,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): BundlePackage {
  const fileMap = new Map<string, Uint8Array>();
  fileMap.set("manifest.json", new TextEncoder().encode(JSON.stringify(manifest)));
  fileMap.set("RECORD", new TextEncoder().encode("record"));
  for (const [path, content] of Object.entries(files)) {
    fileMap.set(path, new TextEncoder().encode(content));
  }
  return { identity, manifest, files: fileMap, integrity: "sha256-stub" };
}

const ROOT = pkg(
  "@acme/agent@1.0.0",
  {
    type: "agent",
    timeout: 120,
    dependencies: { integrations: { "@acme/docs": "^1.0.0" } },
  },
  { "prompt.md": "Do the task." },
);
const SKILL = pkg(
  "@acme/report-style@1.2.0",
  { name: "@acme/report-style", version: "1.2.0", type: "skill" },
  {
    "SKILL.md":
      "---\nname: report-style\ndescription: How reports are written.\n---\nUse headings.",
    "references/tone.md": "Be brief.",
  },
);
const INTEGRATION = pkg(
  "@acme/docs@1.0.0",
  { name: "@acme/docs", version: "1.0.0", type: "integration", description: "Docs API" },
  { "INTEGRATION.md": "Call search first.", "server/index.js": "secret server code" },
);

const bundle: Bundle = {
  bundleFormatVersion: "1.0",
  root: ROOT.identity,
  packages: new Map([
    [ROOT.identity, ROOT],
    [SKILL.identity, SKILL],
    [INTEGRATION.identity, INTEGRATION],
  ]),
  integrity: "sha256-stub",
};

const uploads = [
  { name: "brief.txt", path: "appstrate://run-input/brief.txt", size: 12, type: "text/plain" },
  { name: "photo.png", path: "photo.png", size: 40, type: "image/png", unreadable: true as const },
];

/** The run's whole model input: the system prompt, then the task. */
function render(hostedWorkspace?: "none"): string {
  const { systemPrompt, task } = renderPlatformPrompt(
    buildPlatformPromptInputs(
      bundle,
      { runId: "run_x", input: {} },
      {
        platformName: "Appstrate",
        timeoutSeconds: 120,
        runsInAgentImage: true,
        workspaceTmpfsSizeMb: 512,
        agentResources: { memoryMb: 1024, cpu: 1, semantics: "limits" },
        deliverables: true,
        resourceReadTool: "read_resource",
        uploads,
        availableIntegrationIds: ["@acme/docs"],
        ...(hostedWorkspace ? { hostedWorkspace } : {}),
      },
    ),
  );
  return `${systemPrompt}\n${task}`;
}

describe("platform prompt without a sandbox", () => {
  const prompt = render("none");

  it("says nothing of a container, workspace, disk, compute, shell or `./outputs/`", () => {
    for (const absent of [
      "container",
      "Workspace",
      "Disk",
      "Compute",
      "Python",
      "curl",
      "outputs/",
      "filesystem",
      "working directory",
      ".pi/",
    ]) {
      expect(prompt).not.toContain(absent);
    }
    expect(prompt).toContain("You have 120 seconds to complete this task.");
  });

  it("publishes what the agent writes with `publish_file`", () => {
    expect(prompt).toContain("## Deliverables");
    expect(prompt).toContain("with the `publish_file` tool, passing its content.");
  });

  it("lists the skills and the integration doc by URI, read with the named tool", () => {
    expect(prompt).toContain("<available_skills>");
    expect(prompt).toContain("<name>report-style</name>");
    expect(prompt).toContain("<description>How reports are written.</description>");
    expect(prompt).toContain("<location>skill://@acme/report-style/SKILL.md</location>");
    expect(prompt).toContain("<location>integration://@acme/docs/INTEGRATION.md</location>");
    expect(prompt).toContain("with the `read_resource` tool");
  });

  it("lists input files by their URI, and a binary one as not readable", () => {
    expect(prompt).toContain("read one with the `read_resource` tool, by its URI");
    expect(prompt).toContain("→ `appstrate://run-input/brief.txt`");
    expect(prompt).toMatch(/photo\.png.*not readable without a sandbox/);
    expect(prompt).not.toContain("→ `photo.png`");
  });

  it("keeps the communication contract and the task prompt last", () => {
    expect(prompt).toContain("### Communication");
    expect(prompt.endsWith("\n---\n\nDo the task.")).toBe(true);
  });
});

describe("platform prompt of a loop in its own workspace", () => {
  const prompt = render();

  it("keeps the container wording, lists no skills and reads integration docs by URI", () => {
    expect(prompt).toContain("inside an isolated, ephemeral container");
    expect(prompt).toContain("## Deliverables");
    expect(prompt).not.toContain("<available_skills>");
    expect(prompt).toContain("<location>integration://@acme/docs/INTEGRATION.md</location>");
    expect(prompt).not.toContain(".pi/");
  });
});

describe("readBundleResource", () => {
  const text = (uri: string) => readBundleResource(bundle, uri)?.text ?? null;

  it("serves a skill's files and an integration's doc from the bundle", () => {
    expect(text("skill://@acme/report-style/SKILL.md")).toContain("Use headings.");
    expect(text("skill://@acme/report-style/references/tone.md")).toBe("Be brief.");
    expect(text("integration://@acme/docs/INTEGRATION.md")).toBe("Call search first.");
  });

  it("serves nothing else: packaging files, server code, unknown members or paths", () => {
    expect(text("skill://@acme/report-style/manifest.json")).toBeNull();
    expect(text("skill://@acme/report-style/RECORD")).toBeNull();
    expect(text("skill://@acme/report-style/missing.md")).toBeNull();
    expect(text("skill://@acme/other/SKILL.md")).toBeNull();
    expect(text("skill://@acme/docs/INTEGRATION.md")).toBeNull();
    expect(text("integration://@acme/docs/server/index.js")).toBeNull();
    expect(text("integration://@acme/report-style/INTEGRATION.md")).toBeNull();
    expect(text("skill://@acme/report-style/references%2Ftone.md")).toBeNull();
    expect(text("appfile://file_abc")).toBeNull();
  });
});
