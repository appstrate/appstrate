// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the tool-descriptor `_meta` readers: the integration tool an
 * exposed descriptor serves, and the agent launch prompt's metadata.
 */

import { describe, it, expect } from "bun:test";
import {
  AGENT_PROMPT_META_KEY,
  readAgentPromptIntegration,
  readAgentPromptMeta,
} from "../src/agent-prompt-meta.ts";
import { readToolIntegration, TOOL_INTEGRATION_META_KEY } from "../src/tool-meta.ts";

describe("readToolIntegration", () => {
  it("reads the integration tool a descriptor exposes, its title when present", () => {
    expect(
      readToolIntegration({
        _meta: { [TOOL_INTEGRATION_META_KEY]: { id: "@acme/gh", tool: "list_issues" } },
      }),
    ).toEqual({ id: "@acme/gh", tool: "list_issues" });
    expect(
      readToolIntegration({
        _meta: {
          [TOOL_INTEGRATION_META_KEY]: { id: "@acme/gh", tool: "list_issues", title: "Issues" },
        },
      }),
    ).toEqual({ id: "@acme/gh", tool: "list_issues", title: "Issues" });
  });

  it("is undefined without a complete identity", () => {
    expect(readToolIntegration({})).toBeUndefined();
    expect(
      readToolIntegration({ _meta: { [TOOL_INTEGRATION_META_KEY]: { id: "@acme/gh" } } }),
    ).toBeUndefined();
    expect(
      readToolIntegration({ _meta: { [TOOL_INTEGRATION_META_KEY]: { id: "", tool: "x" } } }),
    ).toBeUndefined();
    expect(
      readToolIntegration({ _meta: { [TOOL_INTEGRATION_META_KEY]: { id: "@acme/gh", tool: "" } } }),
    ).toBeUndefined();
    expect(
      readToolIntegration({
        _meta: { [TOOL_INTEGRATION_META_KEY]: { id: "@acme/gh", tool: "x", title: "" } },
      }),
    ).toEqual({ id: "@acme/gh", tool: "x" });
    expect(readToolIntegration({ _meta: { [TOOL_INTEGRATION_META_KEY]: "x" } })).toBeUndefined();
  });
});

describe("readAgentPromptMeta", () => {
  const key = AGENT_PROMPT_META_KEY;
  it("reads a well-formed payload", () => {
    const integrations = [{ id: "@acme/gmail", name: "Gmail", icon: null }];
    expect(
      readAgentPromptMeta({
        [key]: {
          packageId: "@a/b",
          spaceId: "spc_a",
          icon: "lucide:bot",
          color: null,
          integrations,
        },
      }),
    ).toEqual({
      packageId: "@a/b",
      spaceId: "spc_a",
      icon: "lucide:bot",
      color: null,
      integrations,
    });
  });
  it("is null when missing or malformed", () => {
    const base = { packageId: "@a/b", spaceId: "spc_a", icon: null, color: null, integrations: [] };
    expect(readAgentPromptMeta(undefined)).toBeNull();
    expect(readAgentPromptMeta({})).toBeNull();
    expect(readAgentPromptMeta({ [key]: { ...base, packageId: "" } })).toBeNull();
    expect(readAgentPromptMeta({ [key]: { ...base, spaceId: "" } })).toBeNull();
    expect(readAgentPromptMeta({ [key]: { ...base, spaceId: undefined } })).toBeNull();
    expect(readAgentPromptMeta({ [key]: { ...base, icon: 1 } })).toBeNull();
    expect(
      readAgentPromptMeta({
        [key]: { packageId: "@a/b", spaceId: "spc_a", icon: null, integrations: [] },
      }),
    ).toBeNull();
    expect(readAgentPromptMeta({ [key]: { ...base, integrations: undefined } })).toBeNull();
  });
  it("drops a malformed integration entry alone, an empty id included, keeping the agent", () => {
    const gmail = { id: "@acme/gmail", name: "Gmail", icon: null };
    const read = readAgentPromptMeta({
      [key]: {
        packageId: "@a/b",
        spaceId: "spc_a",
        icon: null,
        color: null,
        integrations: [
          gmail,
          { id: "@acme/x", icon: null },
          { id: "", name: "Ghost", icon: null },
          { id: "@acme/y", name: "Y", icon: 3 },
          null,
        ],
      },
    });
    expect(read?.integrations).toEqual([gmail]);
  });
});

describe("readAgentPromptIntegration", () => {
  it("reads an entry, and refuses an empty id, a missing name or a non-string icon", () => {
    expect(readAgentPromptIntegration({ id: "@a/x", name: "X", icon: "logos:x" })).toEqual({
      id: "@a/x",
      name: "X",
      icon: "logos:x",
    });
    expect(readAgentPromptIntegration({ id: "", name: "X", icon: null })).toBeNull();
    expect(readAgentPromptIntegration({ id: "@a/x", icon: null })).toBeNull();
    expect(readAgentPromptIntegration({ id: "@a/x", name: "X", icon: 1 })).toBeNull();
  });
});
