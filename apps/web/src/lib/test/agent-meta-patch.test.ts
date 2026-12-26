// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { readAgentInteractionMode } from "@appstrate/core/validation";
import { agentAppearancePatch, agentInteractionPatch } from "../agent-meta-patch.ts";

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

describe("agentInteractionPatch", () => {
  const KEY = "dev.appstrate/interaction";

  it("writes the mark core reads, and nothing else", () => {
    const patch = agentInteractionPatch({}, "conversation");
    expect(patch).toStrictEqual({ _meta: { [KEY]: { mode: "conversation" } } });
    expect(readAgentInteractionMode(patch)).toBe("conversation");
  });

  it("keeps the other _meta entries and the other fields of its own", () => {
    const manifest = {
      _meta: { "dev.appstrate/ui": { color: "rose" }, [KEY]: { mode: "form", other: 1 } },
    };
    expect(agentInteractionPatch(manifest, "conversation")).toStrictEqual({
      _meta: { "dev.appstrate/ui": { color: "rose" }, [KEY]: { mode: "conversation", other: 1 } },
    });
    expect(agentInteractionPatch(manifest, null)).toStrictEqual({
      _meta: { "dev.appstrate/ui": { color: "rose" }, [KEY]: { other: 1 } },
    });
  });

  it("removes the mark and prunes the _meta objects it leaves empty", () => {
    const marked = { _meta: { [KEY]: { mode: "conversation" } } };
    expect(agentInteractionPatch(marked, null)).toStrictEqual({ _meta: undefined });
  });

  it("does not change the manifest it reads", () => {
    const marked = { _meta: { [KEY]: { mode: "conversation" } } };
    agentInteractionPatch(marked, null);
    expect(marked).toStrictEqual({ _meta: { [KEY]: { mode: "conversation" } } });
  });
});
