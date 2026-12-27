// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { describe, it, expect } from "bun:test";
import { renderPlatformPrompt } from "../../src/bundle/platform-prompt.ts";
import type { ExecutionContext } from "../../src/types/execution-context.ts";

function ctx(overrides: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    runId: "run_test",
    input: {},
    ...overrides,
  };
}

/** The form of a run whose workspace is a sandbox: the only one that states a machine's facts. */
const hostedWorkspace = "sandbox" as const;

describe("renderPlatformPrompt", () => {
  it("emits a System + Environment section with the default platform name", () => {
    const out = renderPlatformPrompt({ template: "TEMPLATE", context: ctx() }).systemPrompt;
    expect(out).toContain("## System");
    expect(out).toContain("running on the Appstrate platform");
    expect(out).toContain("### Environment");
  });

  it("tells a run no host process holds that it acts on the user's machine", () => {
    const out = renderPlatformPrompt({ template: "TEMPLATE", context: ctx() }).systemPrompt;
    expect(out).toContain("directly on the user's machine, with the user's rights");
    expect(out).toContain("Nothing isolates you from it");
    expect(out).toContain("Whatever you change outside your workspace stays changed after the run");
    expect(out).toContain(
      "Do NOT read, modify or delete the user's files beyond the workspace, nor change the system, unless the task asks for it",
    );
    expect(out).toContain("- **Workspace**: your current working directory is a temporary");
    expect(out).toContain("**Network access**: Outbound HTTP/HTTPS is available");
    for (const claim of ["container", "sandbox", "isolated", "ephemeral"]) {
      expect(out.toLowerCase()).not.toContain(claim);
    }
  });

  it("advertises the pre-installed Python data libraries in the pi runner image (#628)", () => {
    const out = renderPlatformPrompt({
      template: "TEMPLATE",
      context: ctx(),
      runsInAgentImage: true,
      hostedWorkspace,
    }).systemPrompt;
    expect(out).toContain("`openpyxl`, `pandas`, `requests`, `pypdf`, `PyPDF2`, `yaml`, `bs4`");
    expect(out).toContain("no `pip install` needed");
    expect(out).toContain("run `pip install` before the first import");
  });

  it("offers direct HTTP and `pip install` when the sandbox's network is open", () => {
    for (const sandboxEgress of [undefined, "open"] as const) {
      const out = renderPlatformPrompt({
        template: "TEMPLATE",
        context: ctx(),
        runsInAgentImage: true,
        hostedWorkspace,
        ...(sandboxEgress ? { sandboxEgress } : {}),
      }).systemPrompt;
      expect(out).toContain("Outbound HTTP/HTTPS is available");
      expect(out).toContain("run `pip install` before the first import");
      expect(out).not.toContain("Network access**: none");
    }
  });

  it("closes the network, package installs and network tools under closed egress", () => {
    const out = renderPlatformPrompt({
      template: "TEMPLATE",
      context: ctx(),
      runsInAgentImage: true,
      hostedWorkspace,
      sandboxEgress: "closed",
      workspaceTmpfsSizeMb: 512,
    }).systemPrompt;
    expect(out).toContain("**Network access**: none.");
    expect(out).toContain("refused by the platform's policy, not by an outage");
    expect(out).toContain("through your integration tools");
    expect(out).toContain("`openpyxl`, `pandas`, `requests`, `pypdf`, `PyPDF2`, `yaml`, `bs4`");
    expect(out).toContain("Nothing else is installed, and nothing else can be.");
    expect(out).toContain("Keep bulky scratch work under `/tmp`");
    expect(out).toContain("`zip`, `unzip` and `node` are installed");
    for (const offer of [
      "Outbound HTTP/HTTPS is available",
      "`pip install` before the first import",
      "`curl`",
      "`git`",
      "`npm`",
      "`npx`",
      "dependency installs",
      "clones",
    ]) {
      expect(out).not.toContain(offer);
    }
  });

  it("advertises the baked shell tools in the pi runner image", () => {
    const out = renderPlatformPrompt({
      template: "TEMPLATE",
      context: ctx(),
      runsInAgentImage: true,
      hostedWorkspace,
    }).systemPrompt;
    expect(out).toContain(
      "`file`, `zip`, `unzip`, `git`, `curl`, `node`, `npm` and `npx` are installed",
    );
  });

  it("advertises the baked poppler PDF tools in the pi runner image (#1653)", () => {
    const out = renderPlatformPrompt({
      template: "TEMPLATE",
      context: ctx(),
      runsInAgentImage: true,
      hostedWorkspace,
    }).systemPrompt;
    expect(out).toContain(
      "`pdftotext`, `pdfinfo`, `pdftoppm` and `pdfimages` (poppler) are installed",
    );
  });

  it("names no image tool where the run does not execute in the pi runner image", () => {
    const out = renderPlatformPrompt({
      template: "TEMPLATE",
      context: ctx(),
      hostedWorkspace,
    }).systemPrompt;
    expect(out).not.toContain("**Python**");
    expect(out).not.toContain("**PDF tools**");
    expect(out).not.toContain("**Shell tools**");
  });

  describe("names only tools the pi runner image installs", () => {
    const RUNNER_DIR = `${import.meta.dir}/../../../../sandbox/runners/pi`;

    /**
     * Where each tool the prompt names comes from in the image: an Alpine
     * package or a venv package `agent-tools.sh` installs, or the Alpine base
     * image's busybox. A tool the prompt starts naming must be added here.
     */
    const PROVIDERS: Record<string, { apk: string } | { pip: string } | { busybox: true }> = {
      python3: { apk: "python3" },
      "pip install": { apk: "py3-pip" },
      openpyxl: { pip: "openpyxl" },
      pandas: { pip: "pandas" },
      requests: { pip: "requests" },
      pypdf: { pip: "pypdf" },
      PyPDF2: { pip: "pypdf2" },
      yaml: { pip: "pyyaml" },
      bs4: { pip: "beautifulsoup4" },
      pdftotext: { apk: "poppler-utils" },
      pdfinfo: { apk: "poppler-utils" },
      pdftoppm: { apk: "poppler-utils" },
      pdfimages: { apk: "poppler-utils" },
      rg: { apk: "ripgrep" },
      fd: { apk: "fd" },
      jq: { apk: "jq" },
      grep: { apk: "grep" },
      sed: { apk: "sed" },
      find: { apk: "findutils" },
      date: { apk: "coreutils" },
      file: { apk: "file" },
      zip: { apk: "zip" },
      unzip: { busybox: true },
      git: { apk: "git" },
      curl: { apk: "curl" },
      node: { apk: "nodejs" },
      npm: { apk: "npm" },
      npx: { apk: "npm" },
    };

    /** The words of every `<command>` line of `script`, its `\\` continuation lines included. */
    function commandWords(script: string, command: string): Set<string> {
      const words = new Set<string>();
      for (const match of script.matchAll(new RegExp(`${command}((?:.*\\\\\n)*.*)`, "g"))) {
        for (const word of match[1]!.split(/[\s\\\\]+/)) {
          if (word && !word.startsWith("-")) words.add(word);
        }
      }
      return words;
    }

    /** The tools the image-bound bullets name, each with what its provider lacks; empty when all are installed. */
    function unmetClaims(script: string, dockerfile: string): string[] {
      const prompt = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        runsInAgentImage: true,
        hostedWorkspace,
      }).systemPrompt;
      const bullets = prompt
        .split("\n")
        .filter((line) => /^- \*\*(Python|PDF tools|Shell tools)\*\*/.test(line));
      expect(bullets).toHaveLength(3);
      const claims = new Set(
        bullets.flatMap((b) => [...b.matchAll(/`([^`]+)`/g)].map((m) => m[1]!)),
      );
      const apk = commandWords(script, "apk add");
      const pip = commandWords(script, "/opt/agent-venv/bin/pip install");
      const alpineBase = /^ARG RUNTIME_IMAGE=\S+-alpine$/m.test(dockerfile);
      const unmet: string[] = [];
      for (const claim of claims) {
        const provider = PROVIDERS[claim];
        if (!provider) unmet.push(`${claim}: no provider known`);
        else if ("apk" in provider && !apk.has(provider.apk))
          unmet.push(`${claim}: apk ${provider.apk}`);
        else if ("pip" in provider && !pip.has(provider.pip))
          unmet.push(`${claim}: pip ${provider.pip}`);
        else if ("busybox" in provider && !alpineBase) unmet.push(`${claim}: busybox`);
      }
      return unmet;
    }

    const read = async () => ({
      script: await Bun.file(`${RUNNER_DIR}/agent-tools.sh`).text(),
      dockerfile: await Bun.file(`${RUNNER_DIR}/Dockerfile`).text(),
    });

    it("installs every tool the prompt names", async () => {
      const { script, dockerfile } = await read();
      expect(dockerfile).toContain("RUN /tmp/agent-tools.sh");
      expect(unmetClaims(script, dockerfile)).toEqual([]);
    });

    it("fails once the script drops a package a claim needs", async () => {
      const { script, dockerfile } = await read();
      const needed = new Set(
        Object.values(PROVIDERS).flatMap((p) => ("apk" in p ? [p.apk] : "pip" in p ? [p.pip] : [])),
      );
      for (const pkg of needed) {
        // Out of the command lines only: the comments name the packages too.
        const dropped = script
          .split("\n")
          .map((line) =>
            line.startsWith("#") ? line : line.replace(new RegExp(`(?<=\\s)${pkg}(?=\\s|$)`), ""),
          )
          .join("\n");
        expect(dropped).not.toBe(script);
        expect(unmetClaims(dropped, dockerfile).join("; ")).toContain(pkg);
      }
      const notAlpine = dockerfile.replace(/(?<=ARG RUNTIME_IMAGE=\S+)-alpine$/m, "-debian");
      expect(unmetClaims(script, notAlpine)).toEqual(["unzip: busybox"]);
    });
  });

  it("emits a Communication section forbidding free-text replies to a hosted run that declares an output", () => {
    const out = renderPlatformPrompt({
      template: "TEMPLATE",
      context: ctx(),
      hostedWorkspace: "none",
      outputSchema: { type: "object", properties: { answer: { type: "string" } } },
    }).systemPrompt;
    expect(out).toContain("### Communication");
    expect(out).toContain("never delivered to the user");
    expect(out).toContain("The only way to communicate with the user is by calling a tool.");
  });

  it("tells the agent to batch independent tool calls (#1029)", () => {
    const out = renderPlatformPrompt({ template: "TEMPLATE", context: ctx() }).systemPrompt;
    expect(out).toContain("**Batch independent tool calls.**");
    expect(out).toContain("issue them together in the same turn");
    expect(out).toContain("one turn per question, not one turn per file");
  });

  it("keeps the batching guidance tool-agnostic (#368 section contract)", () => {
    // Same rule as the rest of the Communication section: the platform owns
    // the invariant ("independent calls may share a turn"), each tool's MCP
    // descriptor `description` owns its own usage prose.
    const out = renderPlatformPrompt({ template: "T", context: ctx() }).systemPrompt;
    const start = out.indexOf("**Batch independent tool calls.**");
    expect(start).toBeGreaterThan(-1);
    const end = out.indexOf("\n\n", start);
    const paragraph = out.slice(start, end > -1 ? end : undefined);
    for (const toolName of ["bash", "grep", "curl", "output", "log", "note", "pin", "python"]) {
      expect(paragraph).not.toContain(toolName);
    }
  });

  it("renders the Communication section and no Tools section (tools come from tools/list)", () => {
    const out = renderPlatformPrompt({ template: "T", context: ctx() }).systemPrompt;
    expect(out.indexOf("### Communication")).toBeGreaterThan(-1);
    expect(out).not.toContain("### Tools");
  });

  it("keeps the Communication section tool-agnostic (no opt-in tool names)", () => {
    // Per the #368 contract, platform-owned section prose must not hardcode
    // a specific tool's usage — that belongs on each tool's MCP descriptor
    // `description` (surfaced via `tools/list`).
    const out = renderPlatformPrompt({ template: "T", context: ctx() }).systemPrompt;
    const start = out.indexOf("### Communication");
    const end = out.indexOf("### Tools", start);
    const slice = out.slice(start, end > -1 ? end : out.indexOf("\n---\n", start));
    expect(slice).not.toContain("output(");
    expect(slice).not.toContain("log(");
    expect(slice).not.toContain("note(");
  });

  it("uses the overridden platformName", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      platformName: "Acme",
    }).systemPrompt;
    expect(out).toContain("running on the Acme platform");
    expect(out).not.toContain("Appstrate");
  });

  it("states the timeout in the task when set", () => {
    const { task } = renderPlatformPrompt({ template: "T", context: ctx(), timeoutSeconds: 60 });
    expect(task).toContain("You have 60 seconds");
  });

  it("omits the timeout when absent", () => {
    expect(renderPlatformPrompt({ template: "T", context: ctx() }).task).toBe("T");
  });

  it("surfaces the workspace tmpfs cap and points bulky work at /tmp (#1019)", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
      workspaceTmpfsSizeMb: 512,
    }).systemPrompt;
    const diskLine = out.split("\n").find((line) => line.startsWith("- **Disk**"));
    expect(diskLine).toBe(
      "- **Disk**: the workspace is a RAM-backed tmpfs capped at 512 MB. " +
        "Keep dependency installs, clones and other bulky scratch work under `/tmp`, " +
        "outside this workspace cap.",
    );
  });

  it("interpolates the operator's actual cap rather than a hardcoded default (#1019)", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
      workspaceTmpfsSizeMb: 2048,
    }).systemPrompt;
    expect(out).toContain("capped at 2048 MB");
    expect(out).not.toContain("512 MB");
  });

  it("surfaces the Firecracker writable-root tmpfs budget without a false /tmp escape", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
      workspaceTmpfsSizePercent: 50,
    }).systemPrompt;
    const diskLine = out.split("\n").find((line) => line.startsWith("- **Disk**"));
    expect(diskLine).toBe(
      "- **Disk**: the writable root, including the workspace, is a RAM-backed tmpfs capped at 50% of guest RAM. " +
        "All writes consume guest RAM shared with everything running in the sandbox. " +
        "Keep installations, clones, and verification artifacts lean.",
    );
    expect(diskLine).not.toContain("/tmp");
  });

  it("prefers the MB workspace cap when both tmpfs representations are supplied", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
      workspaceTmpfsSizeMb: 512,
      workspaceTmpfsSizePercent: 50,
    }).systemPrompt;
    const diskLines = out.split("\n").filter((line) => line.startsWith("- **Disk**"));
    expect(diskLines).toHaveLength(1);
    expect(diskLines[0]).toContain("capped at 512 MB");
    expect(diskLines[0]).not.toContain("guest RAM");
  });

  it("omits the disk line when the workspace is not tmpfs-backed (#1019)", () => {
    // Absent option (unknown backing) and an explicit 0 (disk-backed volume)
    // must both stay silent — a wrong cap is worse than no cap.
    const withoutCap = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
    }).systemPrompt;
    const withZeroCap = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
      workspaceTmpfsSizeMb: 0,
      workspaceTmpfsSizePercent: 0,
    }).systemPrompt;
    expect(withoutCap).not.toContain("**Disk**");
    expect(withZeroCap).toBe(withoutCap);
  });

  it("renders hard sandbox limits without claiming visible cores are reduced", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
      workspaceTmpfsSizeMb: 512,
      agentResources: { memoryMb: 2048, cpu: 3, semantics: "limits" },
    }).systemPrompt;
    const computeLine = out.split("\n").find((line) => line.startsWith("- **Compute**"));
    expect(computeLine).toBe(
      "- **Compute**: hard sandbox limits: 2048 MiB RAM and 3 vCPU quota. " +
        "The RAM-backed workspace counts toward this sandbox RAM limit. " +
        "Exceeding the memory limit can kill a process (often exit 137); " +
        "fit installations and verification work within this budget.",
    );
    expect(computeLine).not.toContain("visible cores");
  });

  it("does not attribute workspace RAM when no tmpfs cap is present", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
      agentResources: { memoryMb: 2048, cpu: 3, semantics: "limits" },
    }).systemPrompt;
    expect(out).toContain("hard sandbox limits: 2048 MiB RAM and 3 vCPU quota");
    expect(out).not.toContain("workspace counts toward this sandbox RAM limit");
  });

  it("renders a distinct microVM sandbox sizing budget", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
      workspaceTmpfsSizePercent: 50,
      agentResources: { memoryMb: 4096, cpu: 7, semantics: "sizing" },
    }).systemPrompt;
    const computeLine = out.split("\n").find((line) => line.startsWith("- **Compute**"));
    expect(computeLine).toBe(
      "- **Compute**: sandbox sizing budget: 4096 MiB RAM and 7 vCPU. " +
        "The microVM adds or shares capacity for the system, so the total visible " +
        "capacity may be higher; keep your work within this budget.",
    );
    expect(computeLine).not.toContain("hard");
    expect(computeLine).not.toContain("workspace counts toward");
  });

  it("omits compute resources when backend semantics are absent", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      hostedWorkspace,
    }).systemPrompt;
    expect(out).not.toContain("**Compute**");
    expect(out).not.toContain("sizing budget");
    expect(out).not.toContain("hard sandbox limits");
  });

  it("renders the integrations catalog with name, description and location", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      integrations: [
        {
          id: "@appstrate/vapi",
          description: "Voice calls",
          location: "integration://@appstrate/vapi/INTEGRATION.md",
        },
      ],
      resourceReadTool: "read_resource",
    }).systemPrompt;
    expect(out).toContain(
      [
        "### Integrations",
        "The following integrations are available in this run. Their tools are listed with your other tools, prefixed by the integration's namespace.",
        "When an integration lists a `<location>`, read it with the `read_resource` tool before your first call to that integration's tools.",
        "",
        "<available_integrations>",
        "  <integration>",
        "    <name>@appstrate/vapi</name>",
        "    <description>Voice calls</description>",
        "    <location>integration://@appstrate/vapi/INTEGRATION.md</location>",
        "  </integration>",
        "</available_integrations>",
        "",
      ].join("\n"),
    );
  });

  it("omits description and location when an entry carries neither", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      integrations: [{ id: "@org/github-mcp" }],
    }).systemPrompt;
    expect(out).toContain("  <integration>\n    <name>@org/github-mcp</name>\n  </integration>");
    expect(out).not.toContain("    <description>");
    expect(out).not.toContain("    <location>");
  });

  it("says in its entry that an integration has its api_call tools alone", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      integrations: [{ id: "@org/docs", withoutServerTools: true }, { id: "@org/gmail" }],
    }).systemPrompt;
    expect(out).toContain(
      [
        "    <name>@org/docs</name>",
        "    <missing_tools>Only its `api_call` tools work in this run: every other tool is missing. Do the work of a missing one with `api_call` only at an address the task or the API's documentation gives, never a guessed one. Otherwise report the tool as unavailable in this run.</missing_tools>",
        "  </integration>",
        "  <integration>",
        "    <name>@org/gmail</name>",
        "  </integration>",
      ].join("\n"),
    );
  });

  it("places the integrations catalog before the unavailable integrations", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      integrations: [{ id: "@org/github-mcp" }],
      unavailableIntegrations: [{ id: "@org/gmail", reason: "it is switched off" }],
    }).systemPrompt;
    const integrations = out.indexOf("### Integrations");
    expect(integrations).toBeGreaterThan(-1);
    expect(out.indexOf("## Unavailable Integrations")).toBeGreaterThan(integrations);
    expect(out).not.toContain("### Skills");
  });

  it("XML-escapes name, description and location", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      integrations: [
        {
          id: "@o/a&b",
          description: `</description><x attr="1">'`,
          location: "integration://@o/<a>/INTEGRATION.md",
        },
      ],
      resourceReadTool: "read_resource",
    }).systemPrompt;
    expect(out).toContain("<name>@o/a&amp;b</name>");
    expect(out).toContain(
      "<description>&lt;/description&gt;&lt;x attr=&quot;1&quot;&gt;&apos;</description>",
    );
    expect(out).toContain("<location>integration://@o/&lt;a&gt;/INTEGRATION.md</location>");
  });

  it("lists unavailable integrations with their reason and forbids claiming results from them", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      unavailableIntegrations: [
        { id: "@org/gmail", reason: "no connection is bound to this run" },
        { id: "@org/drive", reason: "connection 'work': its credentials cannot be delivered" },
      ],
    }).systemPrompt;
    expect(out).toContain("## Unavailable Integrations");
    expect(out).toContain("- **@org/gmail**: no connection is bound to this run");
    expect(out).toContain(
      "- **@org/drive**: connection 'work': its credentials cannot be delivered",
    );
    expect(out).toContain("Never present data or results as coming from these integrations.");
    expect(out).not.toContain("<available_integrations>");
  });

  it("omits the Unavailable Integrations section when nothing is unavailable", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      unavailableIntegrations: [],
    }).systemPrompt;
    expect(out).not.toContain("## Unavailable Integrations");
  });

  it("omits the integrations catalog when the list is absent or empty", () => {
    for (const integrations of [undefined, []]) {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        integrations,
      }).systemPrompt;
      expect(out).not.toContain("### Integrations");
      expect(out).not.toContain("<available_integrations>");
    }
  });

  it("never emits a Connected Providers section or provider_call instructions", () => {
    // Outbound API access is surfaced via integration MCP tools
    // (`{ns}__api_call`), self-documented through MCP tools/list — never
    // through the prompt. The provider prompt dimension is fully removed.
    const out = renderPlatformPrompt({ template: "T", context: ctx() }).systemPrompt;
    expect(out).not.toContain("## Connected Providers");
    expect(out).not.toContain("provider_call");
  });

  it("renders the User Input section with schema type/required info", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx({ input: { topic: "vans" } }),
      inputSchema: {
        properties: {
          topic: { type: "string", description: "Topic to research" },
        },
        required: ["topic"],
      },
    }).task;
    expect(out).toContain("## User Input");
    expect(out).toContain("**topic** (string, required): Topic to research — `vans`");
  });

  it("hides file fields from User Input when the schema marks them", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx({ input: { report: "https://docs.example/r.pdf" } }),
      inputSchema: {
        properties: {
          report: { type: "string", format: "uri", contentMediaType: "application/pdf" },
        },
      },
    }).task;
    expect(out).not.toContain("**report**");
  });

  it("renders the Files section from uploads", () => {
    const out = renderPlatformPrompt({
      template: "T",
      context: ctx(),
      uploads: [
        { name: "report.pdf", path: "./files/report.pdf", size: 2048, type: "application/pdf" },
      ],
    }).task;
    expect(out).toContain("## Files");
    expect(out).toContain("**report.pdf** (application/pdf, 2.0 KB) → `./files/report.pdf`");
    // Neutral wording — an input file may come from a sibling run
    // (`context_files`), not only from a human upload.
    expect(out).toContain("The following files are in your workspace:");
    expect(out).not.toContain("have been uploaded");
  });

  it("lists input files in the task alone: the system prompt reads the same with or without", () => {
    const uploads = [{ name: "r.pdf", path: "./files/r.pdf", size: 100, type: "application/pdf" }];
    const withFiles = renderPlatformPrompt({ template: "T", context: ctx(), uploads });
    const without = renderPlatformPrompt({ template: "T", context: ctx() });
    expect(withFiles.systemPrompt).toBe(without.systemPrompt);
    expect(withFiles.systemPrompt).not.toContain("./files/");
    expect(withFiles.task).toContain("`./files/r.pdf`");
  });

  it("omits the Files section when no uploads are wired", () => {
    const { systemPrompt, task } = renderPlatformPrompt({ template: "T", context: ctx() });
    expect(systemPrompt).toContain("**Workspace**");
    expect(systemPrompt).not.toContain("./files/");
    expect(task).not.toContain("## Files");
  });

  describe("Checkpoint section", () => {
    it("renders the data block when context.checkpoint is set", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ checkpoint: { cursor: "abc", count: 12 } }),
      }).task;
      expect(out).toContain("## Checkpoint");
      expect(out).not.toContain("## Previous State");
      expect(out).toContain('"cursor": "abc"');
      expect(out).toContain('"count": 12');
      // Data-shell prose: present (resume guidance is generic).
      expect(out).toContain("resume work");
    });

    it("does NOT mention specific tool names — usage prose lives on the MCP descriptor (#368)", () => {
      // Post-#368 contract: the platform owns the data shell, tools own
      // their usage prose. The Checkpoint section must not name any
      // tool — instructions for updating the checkpoint flow in via the
      // `pin` tool's MCP descriptor `description` (surfaced through
      // `tools/list`) when that tool is loaded.
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ checkpoint: { cursor: "abc" } }),
      }).task;
      const sectionStart = out.indexOf("## Checkpoint");
      const sectionEnd = out.indexOf("\n## ", sectionStart + 1);
      const slice = out.slice(sectionStart, sectionEnd > -1 ? sectionEnd : undefined);
      expect(slice).not.toContain("pin(");
      expect(slice).not.toContain("read-only carry-over");
    });

    it("omits the section entirely when context.checkpoint is null/undefined", () => {
      const out = renderPlatformPrompt({ template: "T", context: ctx() }).task;
      expect(out).not.toContain("## Checkpoint");
    });
  });

  describe("Pinned Slots section", () => {
    it("omits the section when pinnedSlots is undefined", () => {
      const out = renderPlatformPrompt({ template: "T", context: ctx() }).task;
      expect(out).not.toContain("## Pinned Slots");
    });

    it("omits the section when pinnedSlots is an empty object", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ pinnedSlots: {} }),
      }).task;
      expect(out).not.toContain("## Pinned Slots");
    });

    it("renders the section with sorted keys for deterministic output", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({
          pinnedSlots: {
            zeta: "last alphabetically",
            alpha: "first alphabetically",
            mu: "middle",
          },
        }),
      }).task;
      expect(out).toContain("## Pinned Slots");
      const alphaIdx = out.indexOf("### alpha");
      const muIdx = out.indexOf("### mu");
      const zetaIdx = out.indexOf("### zeta");
      expect(alphaIdx).toBeGreaterThan(-1);
      expect(muIdx).toBeGreaterThan(alphaIdx);
      expect(zetaIdx).toBeGreaterThan(muIdx);
    });

    it("renders string values plain (no JSON fence)", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ pinnedSlots: { persona: "You are a helpful assistant." } }),
      }).task;
      expect(out).toContain("### persona");
      expect(out).toContain("You are a helpful assistant.");
      // The string slot itself must not be wrapped in a json fence.
      const slotIdx = out.indexOf("### persona");
      const slotEnd = out.indexOf("###", slotIdx + 1);
      const slotBlock = out.slice(slotIdx, slotEnd > -1 ? slotEnd : undefined);
      expect(slotBlock).not.toContain("```json");
    });

    it("renders structured values inside a fenced JSON block", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({
          pinnedSlots: {
            goals: { primary: "ship", secondary: ["test", "doc"] },
          },
        }),
      }).task;
      expect(out).toContain("### goals");
      expect(out).toContain("```json");
      expect(out).toContain('"primary": "ship"');
      expect(out).toContain('"secondary"');
    });

    it("does NOT mention specific tool names — usage prose lives on the MCP descriptor (#368)", () => {
      // Post-#368 contract: data block only. The `pin` instructions
      // for updating slots come from the `pin` tool's MCP descriptor
      // `description` (surfaced via `tools/list`) when that tool is in
      // the bundle's dependency tree.
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ pinnedSlots: { persona: "anything" } }),
      }).task;
      const sectionStart = out.indexOf("## Pinned Slots");
      const sectionEnd = out.indexOf("\n## ", sectionStart + 1);
      const slice = out.slice(sectionStart, sectionEnd > -1 ? sectionEnd : undefined);
      expect(slice).not.toContain("pin(");
      expect(slice).not.toContain("read-only in this build");
    });

    it("renders after the Checkpoint section when both are present", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({
          checkpoint: { cursor: "x" },
          pinnedSlots: { persona: "you are X" },
        }),
      }).task;
      const checkpointIdx = out.indexOf("## Checkpoint");
      const pinnedIdx = out.indexOf("## Pinned Slots");
      expect(checkpointIdx).toBeGreaterThan(-1);
      expect(pinnedIdx).toBeGreaterThan(checkpointIdx);
    });
  });

  describe("Memory section (#368)", () => {
    it("renders the data block with pinned memories listed", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({
          memories: [
            { content: "fact one", createdAt: 1_700_000_000_000 },
            { content: "fact two", createdAt: 1_700_000_100_000 },
          ],
        }),
      }).task;
      expect(out).toContain("## Memory");
      expect(out).toContain("Pinned memories");
      expect(out).toContain("- fact one");
      expect(out).toContain("- fact two");
    });

    it("omits the section entirely when there are no memories", () => {
      // The platform prompt is data-driven. With no memories and no
      // fallback prose, the `## Memory` header is suppressed — the LLM
      // discovers the archive through the `recall_memory` tool of
      // `@appstrate/platform`, whose description `tools/list` surfaces.
      const out = renderPlatformPrompt({ template: "T", context: ctx() }).task;
      expect(out).not.toContain("## Memory");
      expect(out).not.toContain("No memories are currently pinned");
    });

    it("does NOT mention specific tool names — archive APIs live on the MCP descriptor", () => {
      // Data block only. Instructions for `note`,
      // `recall_memory`, `pin` come from each tool's MCP descriptor
      // `description` (surfaced via `tools/list`) when the tool is wired.
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({
          memories: [{ content: "fact", createdAt: 1_700_000_000_000 }],
        }),
      }).task;
      const sectionStart = out.indexOf("## Memory");
      const sectionEnd = out.indexOf("\n## ", sectionStart + 1);
      const slice = out.slice(sectionStart, sectionEnd > -1 ? sectionEnd : undefined);
      expect(slice).not.toContain("note({ content })");
      expect(slice).not.toContain("recall_memory({");
      expect(slice).not.toContain("pin({ key");
    });

    it("renders memories regardless of which tools are wired — data is data", () => {
      // The v1→v2 dep-removal scenario: agent v1 shipped the `note` tool
      // and accumulated memories; v2 dropped the dep. The platform
      // still surfaces the carry-over memory list (it's informative
      // context); the absence of the `note` tool from `tools/list` is
      // what tells the LLM it cannot write new ones.
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({
          memories: [{ content: "carry-over fact", createdAt: 1_700_000_000_000 }],
        }),
      }).task;
      expect(out).toContain("## Memory");
      expect(out).toContain("- carry-over fact");
    });

    it("does not inject recall_memory docs into the prompt (the LLM learns it from tools/list)", () => {
      // The archive API is documented on the `recall_memory` MCP tool's
      // own description (surfaced via tools/list), never re-rendered in
      // the prompt.
      const recallDoc =
        "## recall_memory\n\nUse `recall_memory({ q?, limit? })` to search the archive.";
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ memories: [{ content: "x", createdAt: 1 }] }),
      }).task;
      expect(out).not.toContain(recallDoc);
      expect(out).not.toContain("recall_memory");
    });
  });

  it("never emits sidecar-knowledge sections — run history is surfaced via a typed tool", () => {
    // The prompt never mentions $SIDECAR_URL, regardless of the options
    // bag. Run history is the `run_history` tool of `@appstrate/platform`,
    // whose description `tools/list` surfaces.
    const out = renderPlatformPrompt({ template: "T", context: ctx() }).systemPrompt;
    expect(out).not.toContain("## Run History");
    expect(out).not.toContain("$SIDECAR_URL");
  });

  it("does not surface run_history in a Tools section (it's a typed MCP tool)", () => {
    const out = renderPlatformPrompt({ template: "T", context: ctx() }).systemPrompt;
    expect(out).not.toContain("### Tools");
    expect(out).not.toContain("run_history");
    expect(out).not.toContain("$SIDECAR_URL");
  });

  it("appends raw template verbatim", () => {
    const out = renderPlatformPrompt({
      template: "Template with {{runId}} reference",
      context: ctx(),
    }).task;
    expect(out).toContain("Template with {{runId}} reference");
  });

  it("is the template alone when the run brings no data", () => {
    const out = renderPlatformPrompt({
      template: "USER_TEMPLATE_BODY",
      context: ctx(),
    }).task;
    expect(out).toBe("USER_TEMPLATE_BODY");
  });

  it("separates the run's data from the template with ---\\n\\n, the template last", () => {
    const out = renderPlatformPrompt({
      template: "USER_TEMPLATE_BODY",
      context: ctx({ input: { topic: "vans" } }),
    }).task;
    expect(out.startsWith("## User Input")).toBe(true);
    expect(out.endsWith("\n---\n\nUSER_TEMPLATE_BODY")).toBe(true);
  });

  describe("the split between the system prompt and the task", () => {
    const full = () =>
      renderPlatformPrompt({
        template: "USER_TEMPLATE_BODY",
        context: ctx({
          input: { topic: "vans" },
          checkpoint: { cursor: "c" },
          pinnedSlots: { persona: "p" },
          memories: [{ content: "m", createdAt: 1 }],
        }),
        uploads: [{ name: "r.pdf", path: "./files/r.pdf", size: 1, type: "application/pdf" }],
        integrations: [{ id: "@acme/gmail" }],
        unavailableIntegrations: [{ id: "@acme/slack", reason: "x" }],
        deliverables: true,
        outputSchema: { type: "object", properties: { x: { type: "string" } } },
      });

    it("keeps the instructions in the system prompt, none of the run's data nor the template", () => {
      const { systemPrompt } = full();
      for (const heading of [
        "## System",
        "### Communication",
        "### Integrations",
        "## Unavailable Integrations",
        "## Deliverables",
        "## Output Format",
      ]) {
        expect(systemPrompt).toContain(heading);
      }
      for (const data of [
        "## User Input",
        "## Files",
        "## Checkpoint",
        "## Pinned Slots",
        "## Memory",
        "USER_TEMPLATE_BODY",
        "\n---\n",
      ]) {
        expect(systemPrompt).not.toContain(data);
      }
    });

    it("puts the run's data in the task, in order, the template strictly last", () => {
      const { task } = full();
      const order = [
        "## User Input",
        "## Files",
        "## Checkpoint",
        "## Pinned Slots",
        "## Memory",
        "\n---\n\nUSER_TEMPLATE_BODY",
      ].map((heading) => task.indexOf(heading));
      expect(order.every((at) => at > -1)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(task.endsWith("USER_TEMPLATE_BODY")).toBe(true);
      expect(task).not.toContain("## System");
      expect(task).not.toContain("## Output Format");
    });

    it("keeps the system prompt identical across runs that differ only by their data", () => {
      const base = { template: "T", deliverables: true } as const;
      const one = renderPlatformPrompt({ ...base, context: ctx({ input: { a: 1 } }) });
      const two = renderPlatformPrompt({
        ...base,
        context: ctx({
          input: { a: 2 },
          checkpoint: { c: 1 },
          memories: [{ content: "m", createdAt: 1 }],
        }),
      });
      expect(two.systemPrompt).toBe(one.systemPrompt);
      expect(two.task).not.toBe(one.task);
    });
  });

  describe("Deliverables section", () => {
    it("emits the section, publishing with `publish_file` or `./outputs/`, only when opted in", () => {
      const withIt = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        deliverables: true,
      }).systemPrompt;
      expect(withIt).toContain("## Deliverables");
      expect(withIt).toContain("with the `publish_file` tool, passing its content.");
      expect(withIt).toContain("`./outputs/`");
      expect(withIt).toContain("published automatically as a downloadable");
      expect(withIt).toContain("remain understandable outside this run");
      expect(withIt).toContain("`analyse-concurrents-restaurants-lyon.md`");
      expect(withIt).toContain("Never use context-free names");

      const without = renderPlatformPrompt({ template: "T", context: ctx() }).systemPrompt;
      expect(without).not.toContain("## Deliverables");
    });

    it("is a section of the system prompt, never of the task", () => {
      const { systemPrompt, task } = renderPlatformPrompt({
        template: "USER_TEMPLATE_BODY",
        context: ctx(),
        deliverables: true,
      });
      expect(systemPrompt).toContain("## Deliverables");
      expect(task).not.toContain("## Deliverables");
    });

    it("renders before the Output Format section when both are present", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        deliverables: true,
        outputSchema: { type: "object", properties: { x: { type: "string" } } },
      }).systemPrompt;
      const deliverablesIdx = out.indexOf("## Deliverables");
      const outputIdx = out.indexOf("## Output Format");
      expect(deliverablesIdx).toBeGreaterThan(-1);
      expect(outputIdx).toBeGreaterThan(deliverablesIdx);
    });
  });

  describe("Output Format section", () => {
    const schema = {
      type: "object",
      required: ["random"],
      properties: {
        random: { type: "number", description: "A random float between 0 and 1" },
      },
    };

    it("emits the section when outputSchema is provided", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        outputSchema: schema,
      }).systemPrompt;
      expect(out).toContain("## Output Format");
      expect(out).toContain("exactly once");
      expect(out).toContain("do not probe");
    });

    it("omits the section when outputSchema is absent", () => {
      const without = renderPlatformPrompt({ template: "T", context: ctx() }).systemPrompt;
      expect(without).not.toContain("## Output Format");
    });

    it("lists each property with type, required flag, and description", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        outputSchema: schema,
      }).systemPrompt;
      expect(out).toContain("### Required shape");
      expect(out).toContain("- **random** (number, required): A random float between 0 and 1");
    });

    it("prints no shape heading for a schema without properties", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        outputSchema: { type: "object", properties: {}, additionalProperties: true },
      }).systemPrompt;
      expect(out).toContain("## Output Format");
      expect(out).not.toContain("### Required shape");
      expect(out).toContain("### Full JSON Schema");
    });

    it("marks optional fields as optional", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        outputSchema: {
          type: "object",
          required: ["a"],
          properties: { a: { type: "string" }, b: { type: "number" } },
        },
      }).systemPrompt;
      expect(out).toContain("- **a** (string, required)");
      expect(out).toContain("- **b** (number, optional)");
    });

    it("includes the full JSON Schema block", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        outputSchema: schema,
      }).systemPrompt;
      expect(out).toContain("### Full JSON Schema");
      expect(out).toContain('"required": [\n    "random"\n  ]');
      expect(out).toContain('"type": "number"');
    });

    it("ends the system prompt, never in the task", () => {
      const { systemPrompt, task } = renderPlatformPrompt({
        template: "USER_TEMPLATE_BODY",
        context: ctx(),
        outputSchema: schema,
      });
      expect(systemPrompt.lastIndexOf("\n## ")).toBe(systemPrompt.indexOf("\n## Output Format"));
      expect(task).not.toContain("## Output Format");
    });

    it("renders the terminal `output` tool mandate (single Pi-engine channel)", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        outputSchema: schema,
      }).systemPrompt;
      expect(out).toContain("call the `output` tool");
      expect(out).toContain("exactly once");
      expect(out).not.toContain("StructuredOutput");
      // Schema surfaces are always shown.
      expect(out).toContain("### Required shape");
      expect(out).toContain("### Full JSON Schema");
    });

    it("tolerates schemas without `properties` (list section skipped, full schema still shown)", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx(),
        outputSchema: { type: "string" },
      }).systemPrompt;
      expect(out).toContain("## Output Format");
      expect(out).not.toContain("### Required shape");
      expect(out).toContain("### Full JSON Schema");
    });
  });

  describe("which fields User Input lists", () => {
    const QUESTION = { type: "string", description: "What to answer" };
    type Case = [label: string, schema: object | undefined, input: object, listed: string[]];
    const cases: Case[] = [
      ["the values given, without a schema", undefined, { a: "x" }, ["- **a**: x"]],
      ["the values given, for a schema that names no `properties`", {}, { a: "x" }, ["- **a**: x"]],
      [
        "the values given, for a schema whose `properties` are empty",
        { properties: {} },
        { a: "x", b: [1] },
        ["- **a**: x", "- **b**: [1]"],
      ],
      [
        "the declared fields, with or without a value, and no other",
        { properties: { question: QUESTION, depth: { type: "number" } }, required: ["question"] },
        { question: "Why?", other: "x" },
        [
          "- **question** (string, required): What to answer — `Why?`",
          "- **depth** (number, optional): ",
        ],
      ],
      [
        "the declared fields, when no value is given",
        { properties: { question: QUESTION } },
        {},
        ["- **question** (string, optional): What to answer"],
      ],
    ];

    it.each(cases)("%s", (_, inputSchema, input, listed) => {
      const { task } = renderPlatformPrompt({
        template: "T",
        context: ctx({ input: input as Record<string, unknown> }),
        inputSchema,
      });
      expect(task).toBe(["## User Input\n", ...listed, "\n---\n\nT"].join("\n"));
    });

    it("no section when a schema declares no field and no value is given", () => {
      for (const inputSchema of [undefined, {}, { properties: {} }]) {
        expect(renderPlatformPrompt({ template: "T", context: ctx(), inputSchema }).task).toBe("T");
      }
    });
  });

  describe("User Input value rendering", () => {
    const cases: Array<[string, unknown, string]> = [
      ["object", { a: 1 }, '{"a":1}'],
      ["array of primitives", ["x,y", 2], '["x,y",2]'],
      ["array of objects", [{ id: 1 }, { id: 2 }], '[{"id":1},{"id":2}]'],
      ["nested value", { a: { b: [1, { c: null }] } }, '{"a":{"b":[1,{"c":null}]}}'],
      ["null", null, "null"],
    ];

    for (const [label, value, text] of cases) {
      it(`renders ${label} as JSON without a schema`, () => {
        const out = renderPlatformPrompt({
          template: "T",
          context: ctx({ input: { v: value } }),
        }).task;
        expect(out).toContain(`- **v**: ${text}\n`);
      });

      it(`renders ${label} as JSON in a code span with a schema`, () => {
        const out = renderPlatformPrompt({
          template: "T",
          context: ctx({ input: { v: value } }),
          inputSchema: { properties: { v: { type: "object", description: "D" } } },
        }).task;
        expect(out).toContain(`- **v** (object, optional): D — \`${text}\`\n`);
      });
    }

    it("renders an object for a schema property declared without `properties`", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ input: { v: { k: "x" } } }),
        inputSchema: { properties: { v: { type: "object" } } },
      }).task;
      expect(out).toContain('- **v** (object, optional):  — `{"k":"x"}`\n');
    });

    it("renders a string unchanged without a schema, even with backticks", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ input: { v: "run `ls`" } }),
      }).task;
      expect(out).toContain("- **v**: run `ls`\n");
    });

    it("builds a valid code span around a string containing a backtick", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ input: { v: "run `ls`" } }),
        inputSchema: { properties: { v: { type: "string", description: "D" } } },
      }).task;
      expect(out).toContain("- **v** (string, optional): D — `` run `ls` ``\n");
    });

    it("does not pad when the text neither starts nor ends with a backtick", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ input: { v: "a `b` c" } }),
        inputSchema: { properties: { v: { type: "string", description: "D" } } },
      }).task;
      expect(out).toContain("- **v** (string, optional): D — ``a `b` c``\n");
    });

    it("uses a longer fence than the longest backtick run", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ input: { v: "a ``b`` c" } }),
        inputSchema: { properties: { v: { type: "string", description: "D" } } },
      }).task;
      expect(out).toContain("- **v** (string, optional): D — ```a ``b`` c```\n");
    });

    it("omits an undefined input value when no input schema is given", () => {
      const out = renderPlatformPrompt({
        template: "T",
        context: ctx({ input: { gone: undefined, kept: "x" } }),
      }).task;
      expect(out).not.toContain("gone");
      expect(out).toContain("- **kept**: x\n");
    });
  });
});
