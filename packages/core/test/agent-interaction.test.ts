// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  AGENT_INTERACTION_META_KEY,
  findUndeclaredMessageField,
  readAgentMessageField,
} from "../src/validation.ts";

const agent = (message_field: unknown, properties: unknown = { request: { type: "string" } }) => ({
  _meta: { [AGENT_INTERACTION_META_KEY]: { message_field } },
  input: { schema: { type: "object", properties } },
});

describe("readAgentMessageField", () => {
  it("reads the input field the manifest names, of any type", () => {
    for (const property of [
      { type: "string" },
      { type: "number" },
      { type: "string", format: "uri", contentMediaType: "application/pdf" },
    ]) {
      expect(readAgentMessageField(agent("request", { request: property }))).toBe("request");
    }
  });

  it("reads an agent that names none as null, whatever its fields are called", () => {
    const { input } = agent(undefined, { message: { type: "string" } });
    for (const manifest of [
      {},
      { input },
      { input, _meta: {} },
      { input, _meta: { "dev.appstrate/ui": {} } },
      agent(undefined, { message: { type: "string" } }),
    ]) {
      expect(readAgentMessageField(manifest)).toBeNull();
    }
  });

  it("reads a name the input does not declare as null", () => {
    for (const name of ["topic", "Request", "", "toString"]) {
      expect(readAgentMessageField(agent(name))).toBeNull();
    }
    expect(readAgentMessageField({ _meta: agent("request")._meta })).toBeNull();
  });

  it("reads a malformed manifest as null, at any depth", () => {
    for (const name of [true, 1, null, ["request"], { request: true }]) {
      expect(readAgentMessageField(agent(name))).toBeNull();
    }
    for (const manifest of [
      null,
      "agent",
      { ...agent("request"), _meta: "request" },
      { ...agent("request"), _meta: { [AGENT_INTERACTION_META_KEY]: "request" } },
      { ...agent("request"), input: "request" },
      agent("request", ["request"]),
    ]) {
      expect(readAgentMessageField(manifest)).toBeNull();
    }
  });
});

describe("findUndeclaredMessageField", () => {
  it("accepts a declared field, and an agent that names none", () => {
    for (const manifest of [agent("request"), agent(undefined), {}, null]) {
      expect(findUndeclaredMessageField(manifest)).toEqual([]);
    }
  });

  it("refuses any other value, naming it and the fields of the agent", () => {
    const fields = { request: { type: "string" }, file: { type: "string" } };
    expect(findUndeclaredMessageField(agent("topic", fields))).toEqual([
      {
        path: ["_meta", "dev.appstrate/interaction", "message_field"],
        message:
          '`message_field` must name an input field of the agent, and "topic" is none. Its input fields: `request`, `file`.',
      },
    ]);
    for (const name of [null, "", 1, ["request"]]) {
      expect(findUndeclaredMessageField(agent(name, fields))).toHaveLength(1);
    }
  });

  it("says when the agent has no input field", () => {
    expect(findUndeclaredMessageField(agent("topic", {}))[0]!.message).toEndWith(
      "It has no input field.",
    );
  });
});
