// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { platformToolName } from "@appstrate/core/integration";
import { keptByCall } from "../src/transcript/call-outcome.ts";
import type { ToolCallItem } from "../src/transcript/transcript-rows.ts";

const kept = (name: string, args: unknown, response?: unknown, state = "success") =>
  keptByCall({ name, arguments: args, response: { response }, state } as ToolCallItem);

describe("the package a call created", () => {
  const create = (operation_id: string, body: unknown, state?: string) =>
    kept("invoke_operation", { operation_id }, { status: 201, body }, state);

  it.each([
    ["createAgent", "agent"],
    ["createSkill", "skill"],
    ["createIntegrationPackage", "integration"],
  ] as const)("is named by %s's 201 body: the %s", (operation, type) => {
    const created = { kind: "package", packageId: "@acme/triage", type } as const;
    expect(create(operation, { id: "@acme/triage" })).toEqual(created);
  });

  it("is none for another operation, a body without an id, or a call that failed", () => {
    expect(create("listAgents", { id: "@acme/x" })).toBeNull();
    expect(create("createSkill", {})).toBeNull();
    expect(create("createSkill", null)).toBeNull();
    expect(create("createSkill", { id: "@acme/x" }, "error")).toBeNull();
    expect(kept("get_me", {}, { body: { id: "@acme/x" } })).toBeNull();
  });

  it("is the root of a bundle import, of a type the platform knows", () => {
    const imported = (response: object) => kept("import_package_file", {}, response);
    const root_package_id = "@acme/server";
    expect(imported({ root_package_id, root_type: "integration" })).toEqual({
      kind: "package",
      packageId: root_package_id,
      type: "integration",
    });
    expect(imported({ root_package_id })).toBeNull();
    expect(imported({ root_package_id, root_type: "tool" })).toBeNull();
    expect(imported({ error: "refused" })).toBeNull();
  });
});

describe("the skill a call read", () => {
  it("is the one whose SKILL.md it reads, published or draft, by either tool", () => {
    const skill = { kind: "skill", packageId: "@acme/tone", name: "brand-tone" } as const;
    const published = { uri: "skill://spc_a/acme/tone/brand-tone/SKILL.md" };
    expect(kept("read", published)).toEqual(skill);
    expect(kept(platformToolName("read_resource"), published)).toEqual(skill);
    const draft = { uri: "skill://spc_a/acme/tone@draft/brand-tone/SKILL.md" };
    expect(kept("read_resource", draft)).toEqual(skill);
  });

  it("is none for a file of a skill, another resource, or a malformed input", () => {
    expect(kept("read", { uri: "skill://spc_a/acme/tone/brand-tone/refs/guide.md" })).toBeNull();
    expect(kept("read", { uri: "appfile://spc_a/fil_1" })).toBeNull();
    expect(kept("read", { uri: 42 })).toBeNull();
    expect(kept("read", undefined)).toBeNull();
  });
});

describe("the memory a call wrote", () => {
  const write = (name: string, args: object, memory: unknown) => kept(name, args, { memory });
  const written = { id: 1, key: null, action: "written" } as const;

  it("is read from the response, its text from the call", () => {
    expect(write("note", { content: "Aime le thé" }, written)).toEqual({
      kind: "memory",
      ...written,
      text: "Aime le thé",
    });
  });

  it("has no words when it is a structured value, or deleted", () => {
    const pinned = { id: 2, key: "ville", action: "changed" };
    for (const content of [{ nom: "Lyon" }, '{"nom":"Lyon"}']) {
      expect(write("pin", { key: "ville", content }, pinned)).toMatchObject({
        key: "ville",
        text: null,
      });
    }
    expect(write("pin", { key: "ville", content: "69" }, pinned)).toMatchObject({ text: "69" });
    const deleted = { ...written, action: "deleted" };
    expect(write("edit_note", { id: 1, delete: true }, deleted)).toMatchObject({ text: null });
  });

  it("is none without a write the platform names", () => {
    for (const memory of [undefined, {}, { ...written, id: "3" }, { ...written, action: "?" }]) {
      expect(write("note", { content: "x" }, memory)).toBeNull();
    }
  });
});
