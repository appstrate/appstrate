// SPDX-License-Identifier: Apache-2.0

/** `start_run` as each of its three doors describes it: one tool, whoever serves it. */

import { describe, expect, it } from "bun:test";
import { continueRunRule, shapeStartRun } from "@appstrate/core/start-run-client";
import { startRunTool, type StartRunToolOptions } from "../../../src/services/start-run-tool.ts";

const DOORS: Record<string, StartRunToolOptions> = {
  "an MCP client": { audience: "client", inline: true, namesSpace: true },
  "the chat": { audience: "chat", inline: true, namesSpace: true },
  "a run": { audience: "run", namedSpaces: false },
};
type Property = { type?: string; enum?: string[]; description: string };
const propertiesOf = (options: StartRunToolOptions) =>
  startRunTool(options).inputSchema.properties as Record<string, Property>;

/** What a door adds of its own; the space an MCP call names is the server's to declare. */
const OWN = ["wait", "workspace", "space_id"];
const LAUNCH = {
  kind: "agent",
  scope: "@acme",
  name: "triage",
  version: "1.0.0",
  message: { text: "Sort them" },
  input: { since: "Monday" },
  previous_response_id: "run_1",
  connection_overrides: { "@acme/crm": ["conn_1"] },
  modelId: "sonnet",
  reasoning_level: "high",
};
const INLINE = {
  kind: "inline",
  manifest: { display_name: "Tri" },
  prompt: "Sort them",
  context_files: ["appfile://file_1"],
};

const ANSWER = {
  kind: "answer",
  previous_response_id: "run_1",
  answer: "Monthly",
  message: { text: "From January" },
  connection_overrides: { "@acme/crm": ["conn_1"] },
};

describe("startRunTool", () => {
  const shared = Object.keys({ ...LAUNCH, ...INLINE, ...ANSWER }).sort();

  for (const [door, options] of Object.entries(DOORS)) {
    it(`declares the same arguments to ${door}, each one the shared launch takes`, () => {
      const properties = propertiesOf(options);
      const declared = Object.keys(properties).filter((name) => !OWN.includes(name));
      expect(declared.sort()).toEqual(shared);
      const client = propertiesOf(DOORS["an MCP client"]!);
      for (const name of declared) {
        expect(properties[name]!.description).not.toBe("");
        expect(properties[name]!.type).toBe(client[name]!.type);
        expect(properties[name]!.enum).toEqual(client[name]!.enum);
      }
      expect(startRunTool(options).inputSchema.required).toEqual(["kind"]);
      expect(shapeStartRun(LAUNCH).ok).toBe(true);
      expect(shapeStartRun(INLINE).ok).toBe(true);
      expect(shapeStartRun(ANSWER).ok).toBe(true);
    });
  }

  it("tells the chat to follow up with `continue_run`, every other caller with `start_run`", () => {
    const followUp = (door: string) => propertiesOf(DOORS[door]!).previous_response_id!.description;
    expect(followUp("the chat")).toContain("when `continue_run` cannot");
    expect(followUp("the chat")).not.toContain(continueRunRule(true));
    expect(followUp("a run")).toContain(continueRunRule(true));
    expect(followUp("an MCP client")).toContain(continueRunRule(true));
  });

  it("takes the reply to a question as it is stored, or as a text", () => {
    const { answer } = propertiesOf(DOORS["a run"]!) as unknown as {
      answer: { anyOf: { type?: string; properties?: Record<string, unknown> }[] };
    };
    expect(answer.anyOf.map(({ type }) => type)).toEqual(["object", "string"]);
    expect(Object.keys(answer.anyOf[0]!.properties!)).toEqual(["answers", "skipped"]);
  });

  it("speaks of another space, and of Appstrate, only to a run whose children may leave its own", () => {
    const plain = JSON.stringify(startRunTool(DOORS["a run"]!));
    expect(plain).not.toContain("space_id");
    expect(plain).not.toContain("act in Appstrate");
    const holding = startRunTool({ audience: "run", namedSpaces: true });
    expect(holding.inputSchema.properties).toHaveProperty("space_id");
    expect(holding.description).toContain("`space_id`");
    expect(holding.description).toContain("except launch runs or act in Appstrate");
  });

  it("leaves unsaid what only an inline run takes to a caller that may not compose one", () => {
    const properties = propertiesOf({ audience: "client", inline: false, namesSpace: false });
    expect(properties.kind!.enum).toEqual(["agent", "answer"]);
    for (const name of ["manifest", "prompt", "context_files"]) {
      expect(properties).not.toHaveProperty(name);
    }
  });
});
