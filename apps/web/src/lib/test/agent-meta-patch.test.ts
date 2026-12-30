// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { readAgentMessage } from "@appstrate/core/agent-message";
import { readAgentMessageField } from "@appstrate/core/validation";
import {
  agentAppearancePatch,
  agentMessageFieldPatch,
  agentMessagePatch,
} from "../agent-meta-patch.ts";

describe("agentAppearancePatch", () => {
  it("writes a picked icon and nothing else", () => {
    expect(agentAppearancePatch({}, { icon: "lucide:mail" })).toStrictEqual({
      icon: "lucide:mail",
    });
  });

  it("clears the icon key when the icon is removed", () => {
    expect(agentAppearancePatch({ icon: "lucide:mail" }, { icon: null })).toStrictEqual({
      icon: undefined,
    });
  });

  it("writes a colour under the Appstrate ui meta, keeping the rest of _meta", () => {
    const manifest = {
      _meta: { "com.example/other": { kept: true }, "dev.appstrate/ui": { other: 1 } },
    };
    expect(agentAppearancePatch(manifest, { color: "blue" })).toStrictEqual({
      _meta: {
        "com.example/other": { kept: true },
        "dev.appstrate/ui": { other: 1, color: "blue" },
      },
    });
  });

  it("writes neutral, an explicit choice", () => {
    expect(agentAppearancePatch({}, { color: "neutral" })).toStrictEqual({
      _meta: { "dev.appstrate/ui": { color: "neutral" } },
    });
  });

  it("removes the colour and prunes the _meta objects it leaves empty", () => {
    const manifest = { _meta: { "dev.appstrate/ui": { color: "rose" } } };
    expect(agentAppearancePatch(manifest, { color: null })).toStrictEqual({ _meta: undefined });
  });

  it("keeps the other ui keys and _meta entries when the colour is removed", () => {
    const manifest = {
      _meta: { "com.example/other": { kept: true }, "dev.appstrate/ui": { color: "rose" } },
    };
    expect(agentAppearancePatch(manifest, { color: null })).toStrictEqual({
      _meta: { "com.example/other": { kept: true } },
    });
  });

  it("changes the icon and the colour of one call independently", () => {
    expect(agentAppearancePatch({}, { icon: "lucide:bot", color: "cyan" })).toStrictEqual({
      icon: "lucide:bot",
      _meta: { "dev.appstrate/ui": { color: "cyan" } },
    });
  });
});

describe("agentMessagePatch", () => {
  it("writes the declaration core reads, and nothing else", () => {
    const message = { required: true, attachments: false };
    const patch = agentMessagePatch({ name: "@acme/writer" }, message);
    expect(patch).toEqual({
      _meta: { "dev.appstrate/interaction": { message: { required: true } } },
    });
    expect(readAgentMessage(patch)).toEqual(message);
  });

  it("does not change the manifest it reads", () => {
    const manifest = { _meta: { "dev.appstrate/interaction": { message: { required: true } } } };
    const before = structuredClone(manifest);
    agentMessagePatch(manifest, null);
    agentMessagePatch(manifest, { required: false, attachments: true });
    expect(manifest).toStrictEqual(before);
  });
});

describe("agentMessageFieldPatch", () => {
  const KEY = "dev.appstrate/interaction";

  it("writes the name core reads, and nothing else", () => {
    const patch = agentMessageFieldPatch({}, "request");
    expect(patch).toStrictEqual({ _meta: { [KEY]: { message_field: "request" } } });
    const input = { schema: { type: "object", properties: { request: { type: "string" } } } };
    expect(readAgentMessageField({ ...patch, input })).toBe("request");
  });

  it("keeps the other _meta entries and the other fields of its own", () => {
    const manifest = {
      _meta: { "dev.appstrate/ui": { color: "rose" }, [KEY]: { message_field: "topic", other: 1 } },
    };
    expect(agentMessageFieldPatch(manifest, "request")).toStrictEqual({
      _meta: {
        "dev.appstrate/ui": { color: "rose" },
        [KEY]: { message_field: "request", other: 1 },
      },
    });
    expect(agentMessageFieldPatch(manifest, null)).toStrictEqual({
      _meta: { "dev.appstrate/ui": { color: "rose" }, [KEY]: { other: 1 } },
    });
  });

  it("removes the name and prunes the _meta objects it leaves empty", () => {
    const named = { _meta: { [KEY]: { message_field: "request" } } };
    expect(agentMessageFieldPatch(named, null)).toStrictEqual({ _meta: undefined });
  });

  it("does not change the manifest it reads", () => {
    const named = { _meta: { [KEY]: { message_field: "request" } } };
    agentMessageFieldPatch(named, null);
    expect(named).toStrictEqual({ _meta: { [KEY]: { message_field: "request" } } });
  });
});
