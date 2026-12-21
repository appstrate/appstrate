// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The forms of the platform prompt, pinned whole on one bundle: the loop on
 * the user's machine (`appstrate run`), the loop with no workspace, and the
 * loop outside a workspace it reaches through a sandbox's tools, whether or
 * not one of them reads a file.
 */

import { describe, expect, it } from "bun:test";
import { buildPlatformPromptInputs } from "../../src/bundle/platform-prompt-inputs.ts";
import { renderPlatformPrompt, type PlatformPrompt } from "../../src/bundle/platform-prompt.ts";
import type { Bundle, BundlePackage, PackageIdentity } from "../../src/bundle/types.ts";

function pkg(
  identity: PackageIdentity,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): BundlePackage {
  const fileMap = new Map<string, Uint8Array>();
  fileMap.set("manifest.json", new TextEncoder().encode(JSON.stringify(manifest)));
  for (const [path, content] of Object.entries(files)) {
    fileMap.set(path, new TextEncoder().encode(content));
  }
  return { identity, manifest, files: fileMap, integrity: "sha256-stub" };
}

const ROOT = pkg(
  "@acme/agent@1.0.0",
  { type: "agent", timeout: 120, dependencies: { integrations: { "@acme/docs": "^1.0.0" } } },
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
  { "INTEGRATION.md": "Call search first." },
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

function render(
  form: { noSandboxReadTool?: string; sandboxReadTool?: string; sandboxUriReadTool?: string },
  machine: { sandboxEgress?: "open" | "closed" } = {},
): PlatformPrompt {
  const uploadPath = form.noSandboxReadTool ? "appstrate://run-input/brief.txt" : "files/brief.txt";
  return renderPlatformPrompt(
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
        uploads: [{ name: "brief.txt", path: uploadPath, size: 12, type: "text/plain" }],
        availableIntegrationIds: ["@acme/docs"],
        ...machine,
        ...form,
      },
    ),
  );
}

describe("platform prompt forms", () => {
  it("the loop on the user's machine", () => {
    expect(render({})).toMatchSnapshot();
  });

  it("the loop with no workspace", () => {
    expect(render({ noSandboxReadTool: "read_resource" })).toMatchSnapshot();
  });

  it("the loop outside a sandbox's workspace", () => {
    expect(render({ sandboxReadTool: "sandbox__read_file" })).toMatchSnapshot();
  });

  it("the sandbox form names its read tool and workspace paths, and no container of the loop's own", () => {
    const { systemPrompt, task } = render({ sandboxReadTool: "sandbox__read_file" });
    expect(systemPrompt).toContain("<location>.pi/skills/@acme/report-style/SKILL.md</location>");
    expect(systemPrompt).toContain(
      "<location>.pi/integrations/@acme/docs/INTEGRATION.md</location>",
    );
    expect(systemPrompt).toContain("with the `sandbox__read_file` tool");
    expect(task).toContain("→ `files/brief.txt`");
    expect(task).toContain("with the `sandbox__read_file` tool");
    expect(systemPrompt).toContain("## Deliverables");
    for (const absent of ["container", "cwd", "working directory", "skill://", "sidecar"]) {
      expect(systemPrompt).not.toContain(absent);
      expect(task).not.toContain(absent);
    }
  });

  describe("the sandbox form states the sandbox's machine", () => {
    const sandbox = (o: Record<string, unknown> = {}) =>
      renderPlatformPrompt(
        buildPlatformPromptInputs(
          bundle,
          { runId: "run_x", input: {} },
          { platformName: "Appstrate", sandboxReadTool: "sandbox__read_file", ...o },
        ),
      ).systemPrompt;

    it("outbound network", () => {
      expect(sandbox()).toContain("- **Network access**: Outbound HTTP/HTTPS is available.");
    });

    it("the Python environment and its libraries, when the baked tools are there", () => {
      expect(sandbox({ runsInAgentImage: true })).toContain(
        "- **Python**: `python3` is available with common data libraries pre-installed",
      );
      expect(sandbox()).not.toContain("**Python**");
    });

    it("the PDF tools, when the baked tools are there", () => {
      expect(sandbox({ runsInAgentImage: true })).toContain("- **PDF tools**: `pdftotext`");
      expect(sandbox()).not.toContain("**PDF tools**");
    });

    it("the shell tools, when the baked tools are there", () => {
      expect(sandbox({ runsInAgentImage: true })).toContain(
        "- **Shell tools**: `file`, `zip`, `unzip`, `git` and `curl` are installed.",
      );
      expect(sandbox()).not.toContain("**Shell tools**");
    });

    it("the workspace's disk cap in megabytes", () => {
      expect(sandbox({ workspaceTmpfsSizeMb: 512 })).toContain(
        "- **Disk**: the workspace is a RAM-backed tmpfs capped at 512 MB.",
      );
    });

    it("the workspace's disk cap as a share of guest RAM", () => {
      const prompt = sandbox({ workspaceTmpfsSizePercent: 50 });
      expect(prompt).toContain("capped at 50% of guest RAM.");
      expect(prompt).toContain("shared with everything running in the sandbox.");
    });

    it("no disk line without a cap", () => {
      expect(sandbox()).not.toContain("**Disk**");
    });

    it("hard compute limits", () => {
      const prompt = sandbox({
        workspaceTmpfsSizeMb: 512,
        agentResources: { memoryMb: 2048, cpu: 2, semantics: "limits" },
      });
      expect(prompt).toContain(
        "- **Compute**: hard sandbox limits: 2048 MiB RAM and 2 vCPU quota.",
      );
      expect(prompt).toContain("The RAM-backed workspace counts toward this sandbox RAM limit.");
    });

    it("a compute sizing budget", () => {
      expect(
        sandbox({ agentResources: { memoryMb: 2048, cpu: 2, semantics: "sizing" } }),
      ).toContain("- **Compute**: sandbox sizing budget: 2048 MiB RAM and 2 vCPU.");
    });

    it("no compute line without resources", () => {
      expect(sandbox()).not.toContain("**Compute**");
    });
  });

  it("the loop outside a sandbox's workspace, with no tool of it that reads a file", () => {
    expect(render({ sandboxUriReadTool: "read_resource" })).toMatchSnapshot();
  });

  describe("a sandbox with no tool that reads a file", () => {
    const NO_SANDBOX = "you have no file system, shell or network access of your own";

    it("is described with its machine under open egress", () => {
      const { systemPrompt } = render({ sandboxUriReadTool: "read_resource" });
      expect(systemPrompt).toContain(
        "You execute a specific task in an isolated, ephemeral workspace that you reach through your tools.",
      );
      expect(systemPrompt).toContain("- **Network access**: Outbound HTTP/HTTPS is available.");
      expect(systemPrompt).toContain("- **Compute**: hard sandbox limits: 1024 MiB RAM");
      expect(systemPrompt).toContain("## Deliverables");
      expect(systemPrompt).not.toContain(NO_SANDBOX);
    });

    it("is told its network is closed under closed egress", () => {
      const { systemPrompt } = render(
        { sandboxUriReadTool: "read_resource" },
        { sandboxEgress: "closed" },
      );
      expect(systemPrompt).toContain("- **Network access**: none.");
      expect(systemPrompt).not.toContain("Outbound HTTP/HTTPS is available");
      expect(systemPrompt).not.toContain(NO_SANDBOX);
    });

    it("has skills and integration docs read by URI, and names no tool for its files", () => {
      const { systemPrompt, task } = render({ sandboxUriReadTool: "read_resource" });
      expect(systemPrompt).toContain("<location>skill://@acme/report-style/SKILL.md</location>");
      expect(systemPrompt).toContain(
        "<location>integration://@acme/docs/INTEGRATION.md</location>",
      );
      expect(systemPrompt).toContain("with the `read_resource` tool before acting.");
      expect(systemPrompt).toContain(
        "They also sit in your workspace, under `.pi/skills/` at the path that follows `skill://`.",
      );
      expect(systemPrompt).toContain(
        "read it with the `read_resource` tool before your first call",
      );
      expect(task).toContain("The following files are in your workspace:");
      expect(task).toContain("→ `files/brief.txt`");
      expect(task).toContain("Paths are relative to the workspace root.");
      expect(task).not.toContain("read_resource");
      expect(task).not.toContain("Read them with");
    });
  });

  it("the form without a sandbox is the only one told it has no machine", () => {
    const { systemPrompt } = render({ noSandboxReadTool: "read_resource" });
    expect(systemPrompt).toContain("you have no file system, shell or network access of your own");
    expect(systemPrompt).not.toContain("**Network access**");
    expect(systemPrompt).not.toContain("workspace");
  });

  it("refuses two outside-the-loop forms together", () => {
    for (const pair of [
      { noSandboxReadTool: "read_resource", sandboxReadTool: "x" },
      { noSandboxReadTool: "read_resource", sandboxUriReadTool: "x" },
      { sandboxReadTool: "x", sandboxUriReadTool: "read_resource" },
    ]) {
      expect(() => render(pair)).toThrow("exclusive");
    }
  });
});
