// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * The forms of the platform prompt, pinned whole on one bundle: the loop on
 * the user's machine (`appstrate run`), the hosted loop with no sandbox, and the
 * hosted loop with a sandbox's workspace it reaches through its tools.
 */

import { describe, expect, it } from "bun:test";
import { buildPlatformPromptInputs } from "../../src/bundle/platform-prompt-inputs.ts";
import {
  renderPlatformPrompt,
  type HostedWorkspace,
  type PlatformPrompt,
  type RunLauncher,
} from "../../src/bundle/platform-prompt.ts";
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
  hostedWorkspace?: HostedWorkspace,
  machine: {
    sandboxEgress?: "open" | "closed";
    sharedWorkspaceRoot?: string;
    launchedBy?: RunLauncher;
    launchesRuns?: boolean;
    asksQuestions?: boolean;
    outputSchema?: Record<string, unknown>;
  } = {},
): PlatformPrompt {
  const uploadPath =
    hostedWorkspace === "none" ? "appstrate://run-input/brief.txt" : "files/brief.txt";
  return renderPlatformPrompt(
    buildPlatformPromptInputs(
      bundle,
      { runId: "run_x", input: {} },
      {
        platformName: "Appstrate",
        timeoutSeconds: 120,
        ...(hostedWorkspace !== "none"
          ? {
              runsInAgentImage: true,
              workspaceTmpfsSizeMb: 512,
              agentResources: { memoryMb: 1024, cpu: 1, semantics: "limits" as const },
            }
          : {}),
        deliverables: true,
        resourceReadTool: "read_resource",
        uploads: [{ name: "brief.txt", path: uploadPath, size: 12, type: "text/plain" }],
        availableIntegrationIds: ["@acme/docs"],
        ...(hostedWorkspace ? { hostedWorkspace } : {}),
        ...machine,
      },
    ),
  );
}

describe("platform prompt forms", () => {
  const messages = (hostedWorkspace?: HostedWorkspace) => {
    const { systemPrompt, task } = render(hostedWorkspace);
    return { systemPrompt, task };
  };

  describe("the communication contract", () => {
    const outputSchema = { type: "object", properties: { n: { type: "number" } } };
    /** The section's paragraphs, before the one on batching: who reads what, then how the run ends. */
    const communication = (machine: Parameters<typeof render>[1]) => {
      const paragraphs = render("none", machine).systemPrompt.split("### Communication\n")[1]!;
      const [read, must, ending] = paragraphs.split("\n\n");
      return { contract: `${read}\n\n${must}`, ending };
    };

    it("tells a run launched by another one, with no output schema, that its last message is read", () => {
      const { contract } = communication({ launchedBy: "run" });
      expect(contract).toBe(
        "**Your last message, and only that one, goes to the run that launched this one.** The user " +
          "does not see anything you write as plain text — outside a tool call. The platform may " +
          "retain it as a debug execution trace for run operators, but what you write before your " +
          "last message is delivered to no one.\n\n" +
          "Every result, finding, question, or error that run needs MUST be in your last message. " +
          "What the user must receive from this run itself, such as a file, goes through a tool that " +
          "conveys it.",
      );
      expect(communication({ launchedBy: "run", launchesRuns: true }).contract).toBe(contract);
    });

    it("tells a run launched by a conversation the same, its assistant answering from that message", () => {
      const { contract, ending } = communication({ launchedBy: "conversation" });
      expect(contract).toBe(
        "**Your last message, and only that one, goes to the conversation that launched this run, " +
          "whose assistant answers the user from it.** The user does not see anything you write as " +
          "plain text — outside a tool call. The platform may retain it as a debug execution trace " +
          "for run operators, but what you write before your last message is delivered to no one.\n\n" +
          "Every result, finding, question, or error that conversation needs MUST be in your last " +
          "message. What the user must receive from this run itself, such as a file, goes through a " +
          "tool that conveys it.",
      );
      expect(ending).toBe(
        "**A turn without a tool call ends the run.** Once the work is done, end your turn with " +
          "your result as text and no tool call: this run was launched by a conversation, and your " +
          "last message is the result that conversation receives. Put in it everything that " +
          "conversation needs. Never call a tool to say that you are finished.",
      );
    });

    it("tells a run an application called that its last message is the answer, the ones before it being received too", () => {
      const { contract, ending } = communication({ launchedBy: "application" });
      expect(contract).toBe(
        "**Your last message is your answer to the application that called this agent, which decides " +
          "what its user sees.** The application also receives what you write before it, outside a " +
          "tool call, but does not take it for the answer.\n\n" +
          "Every result, finding, question, or error that application needs MUST be in your last " +
          "message. What the user must receive from this run itself, such as a file, goes through a " +
          "tool that conveys it.",
      );
      expect(ending).toBe(
        "**A turn without a tool call ends the run.** Once the work is done, end your turn with " +
          "your result as text and no tool call: this run was launched by an application, and your " +
          "last message is the result that application receives. Put in it everything that " +
          "application needs. Never call a tool to say that you are finished.",
      );
    });

    it("tells a run launched directly or by a schedule that the user reads its last message", () => {
      const { contract } = communication({});
      expect(contract).toBe(
        "**Your last message, and only that one, is the answer the user reads.** The platform may " +
          "retain what you write before it, outside a tool call, as a debug execution trace for run " +
          "operators, but it is delivered to no one.\n\n" +
          "Every result, finding, question, or error the user needs MUST be in your last message. " +
          "What the user must receive from this run itself, such as a file, goes through a tool that " +
          "conveys it.",
      );
      expect(communication({ launchesRuns: true }).contract).toBe(contract);
    });

    it("sends the questions of a run that can ask them to `ask_user`, not to its last message", () => {
      for (const launchedBy of [undefined, "run", "conversation", "application"] as const) {
        const { contract } = communication({ launchedBy, asksQuestions: true });
        expect(contract).toContain("Every result, finding, or error ");
        expect(contract).toContain(
          "MUST be in your last message. Ask what you need to know with `ask_user`. What the user",
        );
      }
    });

    it("tells a run that declares an output that only its tools reach the user", () => {
      const { contract } = communication({ outputSchema });
      expect(contract).toContain("The only way to communicate with the user is by calling a tool.");
      for (const machine of [
        { launchesRuns: true, outputSchema },
        { launchedBy: "run", outputSchema },
        { launchedBy: "run", launchesRuns: true, outputSchema },
        { launchedBy: "conversation", outputSchema },
        { launchedBy: "application", outputSchema },
      ] as const) {
        expect(communication(machine).contract).toBe(contract);
      }
    });

    it("tells a run on the user's machine that the user reads its messages, and its last one is the result", () => {
      const section = (machine: Parameters<typeof render>[1]) =>
        render(undefined, machine)
          .systemPrompt.split("### Communication\n")[1]!
          .split("\n\n")
          .slice(0, 2);
      const audience =
        "**The user reads every message you write, in the terminal output of this run, and cannot " +
        "reply.** Tell them, as plain text, the findings and errors they need to know.";
      expect(section({})).toEqual([
        audience,
        "**A turn without a tool call ends the run.** Once the work is done, end your turn with " +
          "your result as text and no tool call: your last message is the result the user reads. " +
          "Never call a tool to say that you are finished.",
      ]);
      expect(section({ outputSchema })).toEqual([
        audience,
        "**A turn without a tool call ends the run.** Before that, deliver the result with " +
          '`output`, as "Output Format" below says. Never call a tool to say that you are finished.',
      ]);
    });

    it("says how the run ends", () => {
      const ends = "**A turn without a tool call ends the run.** ";
      const endsOnceAlone =
        "**A turn without a tool call ends the run once no run you launched is still running.** ";
      const sentence =
        "Once the work is done, end your turn with your result as text and no tool call: your last " +
        "message is the result the user reads. ";
      const result =
        "Once the work is done, end your turn with your result as text and no tool call: this run " +
        "was launched by another run, and your last message is the result that run receives. Put " +
        "in it everything that run needs. ";
      const finished = "Never call a tool to say that you are finished.";
      const waiting =
        "With nothing else to do while a run you launched is still running, end your turn with one " +
        "short sentence and no tool call: that does not end this run, it is how you wait. A message " +
        "then brings you that run's result, and this run ends with your turn once none is left. " +
        "Never call a tool to wait, or to say that you are waiting or finished.";
      const output = 'deliver the result with `output`, as "Output Format" below says. ';
      for (const [machine, ending] of [
        [{}, ends + sentence + finished],
        [{ launchedBy: "run" }, ends + result + finished],
        [{ outputSchema }, `${ends}Before that, ${output}${finished}`],
        [{ launchedBy: "run", outputSchema }, `${ends}Before that, ${output}${finished}`],
        [{ launchedBy: "conversation", outputSchema }, `${ends}Before that, ${output}${finished}`],
        [{ launchesRuns: true }, endsOnceAlone + sentence + waiting],
        [{ launchesRuns: true, launchedBy: "run" }, endsOnceAlone + result + waiting],
        [
          { launchesRuns: true, outputSchema },
          `${endsOnceAlone}Once none is left, and before you end your turn, ${output}${waiting}`,
        ],
      ] as const) {
        expect(communication(machine).ending).toBe(ending);
      }
    });
  });

  it("the loop on the user's machine", () => {
    expect(messages()).toMatchSnapshot();
  });

  it("the loop with no workspace", () => {
    expect(messages("none")).toMatchSnapshot();
  });

  it("the loop outside a sandbox's workspace", () => {
    expect(messages("sandbox")).toMatchSnapshot();
  });

  it("the sandbox form reads skills by URI and runs their scripts from the workspace", () => {
    const { systemPrompt, task } = render("sandbox");
    expect(systemPrompt).toContain("<location>skill://@acme/report-style/SKILL.md</location>");
    expect(systemPrompt).toContain("with the `read_resource` tool before acting.");
    expect(systemPrompt).toContain(
      "To run one of a skill's scripts, use its copy in your workspace, under `.pi/skills/` at the path that follows `skill://`.",
    );
    expect(systemPrompt.split(".pi/skills/").length).toBe(2);
    expect(task).toContain("The following files are in your workspace:");
    expect(task).toContain("→ `files/brief.txt`");
    expect(task).toContain("Paths are relative to the workspace root.");
    expect(task).not.toContain("read_resource");
    for (const absent of ["container", "cwd", "working directory", "sidecar"]) {
      expect(systemPrompt).not.toContain(absent);
      expect(task).not.toContain(absent);
    }
  });

  it("a shared workspace names the run's own folder only when something is placed there", () => {
    const bullet = (placed: Partial<Parameters<typeof renderPlatformPrompt>[0]>) =>
      renderPlatformPrompt({
        template: "Do it.",
        context: { runId: "run_x", input: {} } as never,
        hostedWorkspace: "sandbox",
        sharedWorkspaceRoot: ".runs/run_x/",
        ...placed,
      }).task;
    expect(bullet({})).not.toContain("The files placed for you");
    expect(bullet({ uploads: [] })).not.toContain("The files placed for you");
    expect(
      bullet({ uploads: [{ name: "a.txt", path: ".runs/run_x/files/a.txt", size: 1 } as never] }),
    ).toContain("The files placed for you in the shared workspace are under `.runs/run_x/`.");
  });

  it("a shared workspace: whose it is, that nothing locks it, where this run's files are, and who publishes", () => {
    const { systemPrompt, task } = render("sandbox", { sharedWorkspaceRoot: ".runs/run_x/" });
    expect(systemPrompt).toContain("share with other runs");
    expect(systemPrompt).toContain("act on the workspace of the run that launched you");
    expect(systemPrompt).toContain("nothing locks a file");
    expect(task).toContain(
      "The files placed for you in the shared workspace are under `.runs/run_x/`.",
    );
    expect(systemPrompt).not.toContain(".runs/");
    expect(systemPrompt).toContain("hand your work back by naming its paths in your result");
    expect(systemPrompt).toContain(
      "under `.pi/skills/` in the folder of the files placed for you, at the path",
    );
    expect(systemPrompt).toContain(
      "when the run that owns this shared workspace ends, not when yours does, except hidden files",
    );
    for (const absent of [
      "isolated",
      "is destroyed when your run ends",
      "when the run ends, except",
    ]) {
      expect(systemPrompt).not.toContain(absent);
      expect(render("sandbox").systemPrompt).toContain(absent);
    }
  });

  describe("the launch instant", () => {
    const launched = (launchedAt?: Date) =>
      renderPlatformPrompt(
        buildPlatformPromptInputs(
          bundle,
          { runId: "run_x", input: {} },
          {
            platformName: "Appstrate",
            resourceReadTool: "read_resource",
            hostedWorkspace: "none",
            ...(launchedAt ? { launchedAt } : {}),
          },
        ),
      );

    it("is stated in the task in UTC ISO-8601, never in the system prompt", () => {
      const at = new Date("2026-12-21T10:15:30.123Z");
      const { systemPrompt, task } = launched(at);
      expect(task).toContain("This run was launched at 2026-12-21T10:15:30Z (UTC).");
      expect(systemPrompt).toBe(launched().systemPrompt);
      expect(systemPrompt).toBe(launched(new Date("2027-01-01T00:00:00Z")).systemPrompt);
    });

    it("is absent when the run has none", () => {
      expect(launched().task).not.toContain("## Launch");
    });
  });

  it("refuses a document read by URI without the tool that reads it", () => {
    expect(() =>
      renderPlatformPrompt(
        buildPlatformPromptInputs(
          bundle,
          { runId: "run_x", input: {} },
          { availableIntegrationIds: ["@acme/docs"] },
        ),
      ),
    ).toThrow("resourceReadTool");
  });

  describe("the sandbox form states the sandbox's machine", () => {
    const sandbox = (o: Record<string, unknown> = {}) =>
      renderPlatformPrompt(
        buildPlatformPromptInputs(
          bundle,
          { runId: "run_x", input: {} },
          {
            platformName: "Appstrate",
            resourceReadTool: "read_resource",
            hostedWorkspace: "sandbox",
            ...o,
          },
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
        "- **Shell tools**: `rg`, `fd`, `jq`, `file`, `zip`, `unzip`, `git`, `curl`, `node`, `npm` and `npx` are installed.",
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

  it("the sandbox form is told its network is closed under closed egress", () => {
    const { systemPrompt } = render("sandbox", { sandboxEgress: "closed" });
    expect(systemPrompt).toContain("- **Network access**: none.");
    expect(systemPrompt).not.toContain("Outbound HTTP/HTTPS is available");
  });

  it("the form without a sandbox is the only one told it has no machine", () => {
    const NO_SANDBOX = "you have no file system, shell or network access of your own";
    expect(render("none").systemPrompt).toContain(NO_SANDBOX);
    expect(render("sandbox").systemPrompt).not.toContain(NO_SANDBOX);
    const { systemPrompt } = render("none");
    expect(systemPrompt).not.toContain("**Network access**");
    expect(systemPrompt).not.toContain("workspace");
  });
});
