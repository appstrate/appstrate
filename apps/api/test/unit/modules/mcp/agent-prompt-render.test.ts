// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { isValidSkillName } from "@appstrate/afps-shared/companion-files";
import {
  agentPromptDescription,
  agentPromptName,
  renderAgentPrompt,
  scopeCollisionPromptName,
  spaceCollisionPromptName,
  type AgentLaunchView,
} from "../../../../src/modules/mcp/agent-prompt-render.ts";
import {
  CONNECTION_RESOLUTION_WARNING_CODES,
  RUN_LAUNCH_WARNING_CODES,
} from "@appstrate/core/integration";
import { launchStartRun } from "@appstrate/core/start-run-client";

const SPACE_ID = "spc_0f8fad5b";

function view(overrides: Partial<AgentLaunchView> = {}): AgentLaunchView {
  return {
    packageId: "@acme/weekly-report",
    spaceId: SPACE_ID,
    version: "1.2.0",
    title: "Weekly report",
    description: "Summarizes the week.",
    message: null,
    input: {
      schema: {
        type: "object",
        properties: { topic: { type: "string" }, tone: { type: "string" } },
        required: ["topic"],
      },
      values: { tone: "STORED-VALUE" },
      locked_fields: [],
    },
    ...overrides,
  };
}

function callOf(text: string): Record<string, unknown> {
  return JSON.parse(/```json\n\s*(\{"kind"[^\n]*)/.exec(text)![1]!) as Record<string, unknown>;
}

describe("agent prompt names", () => {
  it("prefixes the slugified agent name with run- inside 64 characters", () => {
    expect(agentPromptName("weekly-report")).toBe("run-weekly-report");
    expect(agentPromptName("Weekly Report!")).toBe("run-weekly-report");
    const long = agentPromptName("x".repeat(80));
    expect(long.length).toBe(64);
    expect(isValidSkillName(long)).toBe(true);
  });

  it("cuts the space, never the agent's name, and counts on when taken", () => {
    expect(spaceCollisionPromptName("report", "Beta Team", new Set(["run-report"]))).toBe(
      "run-beta-team-report",
    );
    expect(spaceCollisionPromptName("report", "Beta Team", new Set(["run-beta-team-report"]))).toBe(
      "run-beta-team-report-2",
    );
    const name = "n".repeat(60);
    expect(spaceCollisionPromptName(name, "Lab", new Set())).toBe(`run-${name}`.slice(0, 64));
  });

  it("names another agent with the same name run-<scope>-<name>", () => {
    expect(scopeCollisionPromptName("@other/report", new Set(["run-report"]))).toBe(
      "run-other-report",
    );
    expect(scopeCollisionPromptName("@other/report", new Set(["run-other-report"]))).toBe(
      "run-other-report-2",
    );
  });
});

describe("renderAgentPrompt", () => {
  it("describes the launch as metered", () => {
    expect(agentPromptDescription(view())).toBe(
      'Launches a metered run of the Appstrate agent "Weekly report": Summarizes the week.',
    );
    expect(agentPromptDescription(view({ description: " " }))).toBe(
      'Launches a metered run of the Appstrate agent "Weekly report"',
    );
  });

  it("inlines the contract, never a stored value", () => {
    const text = renderAgentPrompt(view());
    expect(text).toContain('"prompted": [\n      "topic"\n    ]');
    expect(text).toContain('"prefilled": [\n      "tone"\n    ]');
    expect(text).not.toContain("STORED-VALUE");
  });

  it("makes the request the message of an agent that takes one, and of no other", () => {
    const silent = renderAgentPrompt(view(), "Last week");
    expect(callOf(silent)).not.toHaveProperty("message");
    expect(silent).not.toMatch(/"message"|`message\./);
    expect(silent).toContain("Build `input` from the request");

    const optional = renderAgentPrompt(view({ message: { required: false, attachments: false } }));
    expect(callOf(optional)).toMatchObject({ message: {}, input: {} });
    expect(optional).toContain('"message": {\n    "required": false,\n    "attachments": false');
    expect(optional).toContain("- `message.text`: the request in the user's own words, whole.");
    expect(optional).toContain("When it is empty, send none.");
    expect(optional).not.toContain("message.files");

    const required = renderAgentPrompt(view({ message: { required: true, attachments: true } }));
    expect(required).toContain("When it is empty and brings no file, ask for it");
    expect(required).toContain("- `message.files`: the URI of each file that comes");
    expect(required).toContain("Files go in `message.files`, as URIs");
    expect(required).toContain("`createUpload`");
  });

  it("names this server's tools bare and the agent's space in every call", () => {
    const text = renderAgentPrompt(view());
    expect(text).not.toContain("mcp__");
    for (const tool of ["start_run", "invoke_operation", "list_files"]) {
      expect(text).toContain(`\`${tool}\``);
    }
    expect(text).toContain(`"space_id": "${SPACE_ID}"`);
    for (const code of CONNECTION_RESOLUTION_WARNING_CODES) expect(text).toContain(`\`${code}\``);
    for (const code of RUN_LAUNCH_WARNING_CODES) expect(text).toContain(`\`${code}\``);
    // One code names an integration the run used, without an account: not one it lacked.
    expect(text).toMatch(
      /`integration_served_without_connection` alone means the run used the integration without an account .*every other code means the run started without it/,
    );
    expect(text).not.toContain("the run started without those integrations");
  });

  it("treats a configuration refusal as repairable, not as one to stop on", () => {
    const text = renderAgentPrompt(view());
    const repair = text.indexOf("`agent_not_active_in_space`, or a `409`");
    expect(repair).toBeGreaterThan(-1);
    expect(repair).toBeLessThan(text.indexOf("Anything else: report it and stop."));
    expect(text.slice(repair)).toMatch(/^[^\n]*`active_in_spaces`; act only once the user agrees/);
    // The remedies are the server instructions' to teach: one copy.
    expect(text.slice(repair)).toContain(
      "Repair it as the Appstrate server's instructions describe",
    );
    expect(text).not.toContain("setPackageAccess");
  });

  it("sends no `space_id` on a connection pinned to one space, whose tools refuse it", () => {
    const pinned = renderAgentPrompt(view({ spaceId: undefined }));
    expect(pinned).not.toContain("space_id");
    expect(callOf(pinned)).not.toHaveProperty("space_id");
    const withFile = view({
      spaceId: undefined,
      input: {
        schema: {
          type: "object",
          properties: { doc: { type: "string", format: "uri", contentMediaType: "text/csv" } },
        },
        values: {},
        locked_fields: [],
      },
    });
    expect(renderAgentPrompt(withFile)).toContain("`createUpload`");
    expect(renderAgentPrompt(withFile)).not.toContain("space_id");
  });

  it("includes the upload recipe only with an unlocked file field", () => {
    expect(renderAgentPrompt(view())).not.toContain("createUpload");
    const withFile = view({
      input: {
        schema: {
          type: "object",
          properties: { doc: { type: "string", format: "uri", contentMediaType: "text/csv" } },
        },
        values: {},
        locked_fields: [],
      },
    });
    expect(renderAgentPrompt(withFile)).toContain("`createUpload`");
    const locked = { ...withFile, input: { ...withFile.input, locked_fields: ["doc"] } };
    expect(renderAgentPrompt(locked)).not.toContain("createUpload");
  });

  it("ends with the request, or says there is none", () => {
    expect(renderAgentPrompt(view(), "  last week  ").endsWith("## Request\n\nlast week\n")).toBe(
      true,
    );
    expect(renderAgentPrompt(view()).endsWith("## Request\n\n(none)\n")).toBe(true);
    expect(renderAgentPrompt(view(), "").endsWith("## Request\n\n(none)\n")).toBe(true);
  });

  it("renders a start_run call that core's launcher accepts", async () => {
    // The org-wide server consumes `space_id` before `start_run` sees its arguments.
    const { space_id: spaceId, ...call } = callOf(renderAgentPrompt(view()));
    expect(spaceId).toBe(SPACE_ID);
    const requested: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return Response.json({ id: "run_1", status: "pending" }, { status: 201 });
    }) as typeof fetch;
    // Core refuses any argument name its MCP descriptor does not declare.
    const launched = await launchStartRun(call, {
      origin: "https://appstrate.test",
      headers: {},
      fetch: fakeFetch,
    });
    expect(launched.ok).toBe(true);
    expect(requested).toEqual([
      "https://appstrate.test/api/agents/@acme/weekly-report/run?version=1.2.0",
    ]);
  });

  it("refuses an id that is not @scope/name", () => {
    expect(() => renderAgentPrompt(view({ packageId: "weekly-report" }))).toThrow();
  });
});
