// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import type {
  IntegrationManifestAuth,
  IntegrationManifestView,
} from "../../../hooks/use-integrations";
import {
  agentScopes,
  connectPopupInput,
  coveredScopes,
  initialSelection,
  initialSelectionForRequest,
  isToolIncluded,
  missingScopes,
  scopeChoiceFor,
  scopeSetSource,
  scopeSetSourceId,
  selectionFromScopes,
  tickedScopes,
  toggleScope,
  toggleSource,
  toggleTool,
  toolOptions,
  toolSourceId,
  type ScopeSelection,
  type ToolOption,
} from "../connect-scope-choice";

const GOOGLE = {
  type: "oauth2",
  required_scopes: ["openid", "gmail.readonly"],
  scope_catalog: [
    { value: "openid", label: "Identité" },
    { value: "gmail.readonly", label: "Lire les courriels" },
    { value: "gmail.compose", label: "Rédiger des brouillons" },
    { value: "gmail.send", label: "Envoyer des courriels" },
  ],
} as unknown as IntegrationManifestAuth;

const MANIFEST = {
  auths: { google: GOOGLE },
  tools_policy: {
    send_email: { required_scopes: { google: ["gmail.send"] } },
    read_email: { required_scopes: { google: ["gmail.readonly"] } },
  },
} as unknown as IntegrationManifestView;

function choice() {
  const c = scopeChoiceFor(GOOGLE);
  if (!c) throw new Error("expected a choice");
  return c;
}

describe("scopeChoiceFor", () => {
  it("splits the catalog into the required baseline and the rest", () => {
    const c = choice();
    expect(c.baseline).toEqual(["openid", "gmail.readonly"]);
    expect(c.selectable.map((e) => e.value)).toEqual(["gmail.compose", "gmail.send"]);
  });

  it("leaves out of the baseline a required scope that another one implies", () => {
    const c = scopeChoiceFor({
      ...GOOGLE,
      required_scopes: ["email", "userinfo.email", "gmail.readonly"],
      scope_catalog: [
        { value: "email", label: "Adresse e-mail" },
        { value: "userinfo.email", label: "Adresse e-mail (Google)", implies: ["email"] },
        ...(GOOGLE.scope_catalog ?? []),
      ],
    });
    expect(c?.baseline).toEqual(["userinfo.email", "gmail.readonly"]);
    expect(c?.selectable.map((e) => e.value)).not.toContain("email");
  });

  it("offers no choice for a non-oauth2 auth", () => {
    expect(scopeChoiceFor({ type: "api_key" } as unknown as IntegrationManifestAuth)).toBeNull();
    expect(scopeChoiceFor(undefined)).toBeNull();
  });

  it("offers no choice without a catalog", () => {
    const noCatalog = { ...GOOGLE, scope_catalog: undefined };
    expect(scopeChoiceFor(noCatalog as unknown as IntegrationManifestAuth)).toBeNull();
  });

  it("offers no choice when every catalog scope is required", () => {
    const allRequired = {
      ...GOOGLE,
      required_scopes: (GOOGLE.scope_catalog ?? []).map((e) => e.value),
    };
    expect(scopeChoiceFor(allRequired as unknown as IntegrationManifestAuth)).toBeNull();
  });
});

describe("agentScopes", () => {
  const target = { choice: choice(), manifest: MANIFEST, authKey: "google", tools: [] };
  const scopesOf = (entry: Parameters<typeof agentScopes>[1]) => agentScopes(target, entry);

  it("ticks the selectable scopes the agent's tools need, never the baseline", () => {
    expect(scopesOf({ tools: ["read_email", "send_email"] })).toEqual(["gmail.send"]);
  });

  it("adds the agent's explicit scopes", () => {
    const explicit = { tools: ["read_email"], scopes: ["gmail.compose"] };
    expect(scopesOf(explicit)).toEqual(["gmail.compose"]);
  });

  it("ticks nothing for an agent the baseline already covers", () => {
    expect(scopesOf({ tools: ["read_email"] })).toEqual([]);
  });

  it("ticks the scopes of the integration's default_tools for an agent that selects none", () => {
    const inherited = { ...MANIFEST, default_tools: ["send_email"] } as IntegrationManifestView;
    expect(agentScopes({ ...target, manifest: inherited }, {})).toEqual(["gmail.send"]);
    expect(scopesOf({})).toEqual([]);
  });

  it("ticks nothing for a tool blocked in the space, unless the agent names its scope", () => {
    const blocked = { ...target, tools: [{ name: "send_email", status: "blocked" as const }] };
    expect(agentScopes(blocked, { tools: ["send_email"] })).toEqual([]);
    expect(agentScopes(blocked, { tools: ["send_email"], scopes: ["gmail.send"] })).toEqual([
      "gmail.send",
    ]);
  });

  it("ticks nothing for an agent pinned to another auth", () => {
    const pinned = { auth_key: "pat", tools: ["send_email"], scopes: ["gmail.compose"] };
    expect(scopesOf(pinned)).toEqual([]);
  });

  it("ticks for an agent pinned to this auth", () => {
    expect(scopesOf({ auth_key: "google", tools: ["send_email"] })).toEqual(["gmail.send"]);
  });
});

describe("connectPopupInput", () => {
  const target = { packageId: "@acme/gmail", authKey: "google", choice: choice() };

  it("sends an empty list when nothing is ticked: the baseline alone", () => {
    expect(connectPopupInput(target, [])).toEqual({
      packageId: "@acme/gmail",
      authKey: "google",
      scopes: [],
    });
  });

  it("sends no scopes without a choice: the integration's default connection", () => {
    expect(connectPopupInput({ ...target, choice: null }, [])).toEqual({
      packageId: "@acme/gmail",
      authKey: "google",
    });
  });

  it("sends the ticked scopes in catalog order", () => {
    expect(connectPopupInput(target, ["gmail.send", "gmail.compose"])).toEqual({
      packageId: "@acme/gmail",
      authKey: "google",
      scopes: ["gmail.compose", "gmail.send"],
    });
  });
});

describe("toolOptions", () => {
  const target = {
    authKey: "google",
    manifest: { ...MANIFEST, default_tools: ["send_email"] } as IntegrationManifestView,
    choice: choice(),
    tools: [
      { name: "send_email", description: "Envoie un courriel" },
      { name: "read_email" },
      { name: "ping" },
    ],
  };

  it("keeps the tools needing a selectable scope, and marks the default ones", () => {
    // read_email needs only a baseline scope and ping none: neither is a choice.
    expect(toolOptions(target)).toEqual([
      {
        name: "send_email",
        description: "Envoie un courriel",
        scopes: ["gmail.send"],
        isDefault: true,
      },
    ]);
  });

  it("offers no blocked tool, and still one awaiting approval", () => {
    const names = (status: "blocked" | "pending") =>
      toolOptions({ ...target, tools: [{ name: "send_email", status }] }).map((o) => o.name);
    expect(names("blocked")).toEqual([]);
    expect(names("pending")).toEqual(["send_email"]);
  });
});

describe("initialSelection", () => {
  const target = {
    authKey: "google",
    manifest: { ...MANIFEST, default_tools: ["send_email"] } as IntegrationManifestView,
    choice: choice(),
    tools: [{ name: "send_email" }, { name: "read_email" }, { name: "ping" }],
  };

  it("starts on the default tools, their scopes ticked", () => {
    const start = initialSelection(target);
    expect(start.sources.map((s) => s.id)).toEqual([toolSourceId("send_email")]);
    expect(tickedScopes(start)).toEqual(["gmail.send"]);
  });

  it("ticks nothing for a blocked default tool", () => {
    const tools = [{ name: "send_email", status: "blocked" as const }];
    expect(initialSelection({ ...target, tools })).toEqual({
      manual: [],
      dropped: [],
      sources: [],
    });
  });

  it("ticks by hand a default scope no listed tool stands for", () => {
    const start = initialSelection({ ...target, tools: [] });
    expect(start).toEqual({ manual: ["gmail.send"], dropped: [], sources: [] });
  });

  it('starts every listed tool as a source when default_tools is "*"', () => {
    const manifest = {
      ...MANIFEST,
      default_tools: "*",
      tools_policy: {
        ...MANIFEST.tools_policy,
        draft_email: { required_scopes: { google: ["gmail.compose"] } },
      },
    } as unknown as IntegrationManifestView;
    const start = initialSelection({
      ...target,
      manifest,
      tools: [{ name: "send_email" }, { name: "draft_email" }, { name: "read_email" }],
    });
    expect(start.sources.map((s) => s.id)).toEqual([
      toolSourceId("send_email"),
      toolSourceId("draft_email"),
    ]);
    expect(tickedScopes(start).sort()).toEqual(["gmail.compose", "gmail.send"]);
  });
});

describe("scope selection", () => {
  const START: ScopeSelection = { manual: ["read"], dropped: [], sources: [] };
  const WRITER = { id: "@acme/writer", label: "Rédaction", scopes: ["read", "write"] };
  const CLEANER = { id: "@acme/cleaner", label: "Ménage", scopes: ["write", "delete"] };
  const pick = (selection: ScopeSelection, ...sources: (typeof WRITER)[]) =>
    sources.reduce(toggleSource, selection);
  // No `implies` in this catalog: what is covered is what is ticked.
  const NO_IMPLIES = {
    manifest: { auths: {} } as unknown as IntegrationManifestView,
    authKey: "a",
  };
  const missing = (selection: ScopeSelection, sourceId: string) =>
    missingScopes(selection, coveredScopes(selection, NO_IMPLIES), sourceId);
  const included = (selection: ScopeSelection, tool: ToolOption) =>
    isToolIncluded(selection, coveredScopes(selection, NO_IMPLIES), tool);

  it("ticks what a chosen source needs, and unticks only what it alone brought on removal", () => {
    const withWriter = pick(START, WRITER);
    expect(tickedScopes(withWriter).sort()).toEqual(["read", "write"]);
    expect(tickedScopes(pick(withWriter, WRITER))).toEqual(["read"]);
  });

  it("keeps a scope another chosen source still needs", () => {
    const both = pick(START, WRITER, CLEANER);
    expect(tickedScopes(pick(both, CLEANER)).sort()).toEqual(["read", "write"]);
    expect(tickedScopes(pick(both, CLEANER, WRITER))).toEqual(["read"]);
  });

  it("lets a scope a source needs be unticked by hand, and names it as missing", () => {
    const unticked = toggleScope(pick(START, WRITER), "write");
    expect(tickedScopes(unticked)).toEqual(["read"]);
    expect(missing(unticked, WRITER.id)).toEqual(["write"]);
    expect(missing(toggleScope(unticked, "write"), WRITER.id)).toEqual([]);
  });

  it("hands a scope ticked from the start over to the source once unticked by hand", () => {
    const unticked = toggleScope(pick(START, WRITER), "read");
    expect(missing(unticked, WRITER.id)).toEqual(["read"]);
    expect(tickedScopes(pick(toggleScope(unticked, "read"), WRITER))).toEqual([]);
  });

  it("forgets a hand-unticked scope with the last source needing it", () => {
    const removed = pick(toggleScope(pick(START, WRITER), "write"), WRITER);
    expect(removed.dropped).toEqual([]);
    expect(tickedScopes(toggleScope(removed, "write")).sort()).toEqual(["read", "write"]);
  });

  it("ticks again what a newly chosen source needs", () => {
    const unticked = toggleScope(pick(START, WRITER), "write");
    expect(tickedScopes(pick(unticked, CLEANER)).sort()).toEqual(["delete", "read", "write"]);
  });

  it("toggles a scope no source needs by hand alone", () => {
    expect(tickedScopes(toggleScope(START, "delete")).sort()).toEqual(["delete", "read"]);
    expect(tickedScopes(toggleScope(START, "read"))).toEqual([]);
  });

  it("says a tool left unticked is usable once its scopes are ticked", () => {
    const tool = { name: "update", scopes: ["write"], isDefault: false };
    expect(included(START, tool)).toBe(false);
    expect(included(pick(START, WRITER), tool)).toBe(true);
    expect(included(toggleTool(pick(START, WRITER), tool), tool)).toBe(false);
  });

  describe("through the catalog's `implies`", () => {
    // gmail-mcp's shape: `gmail.modify` implies `gmail.send`, the server covers a send with it.
    const IMPLYING = {
      authKey: "google",
      manifest: {
        auths: {
          google: {
            ...GOOGLE,
            scope_catalog: [
              ...(GOOGLE.scope_catalog ?? []),
              { value: "gmail.modify", label: "Modifier", implies: ["gmail.send"] },
            ],
          },
        },
      } as unknown as IntegrationManifestView,
    };
    const covered = (selection: ScopeSelection) => coveredScopes(selection, IMPLYING);
    const FORWARD: ToolOption = { name: "forward", scopes: ["gmail.modify"], isDefault: false };
    const SEND: ToolOption = { name: "send_message", scopes: ["gmail.send"], isDefault: false };
    const DRAFT: ToolOption = { name: "draft", scopes: ["gmail.compose"], isDefault: false };
    const EMPTY: ScopeSelection = { manual: [], dropped: [], sources: [] };

    it("says a tool is usable when a ticked scope implies the one it needs", () => {
      const withForward = toggleTool(EMPTY, FORWARD);
      expect(isToolIncluded(withForward, covered(withForward), SEND)).toBe(true);
    });

    it("does not include a tool whose scope no ticked scope implies", () => {
      const withForward = toggleTool(EMPTY, FORWARD);
      expect(isToolIncluded(withForward, covered(withForward), DRAFT)).toBe(false);
      const withSend = toggleTool(EMPTY, SEND);
      expect(isToolIncluded(withSend, covered(withSend), FORWARD)).toBe(false);
    });

    it("does not call missing a scope unticked by hand that a ticked one still implies", () => {
      const both = toggleTool(toggleTool(EMPTY, FORWARD), SEND);
      const unticked = toggleScope(both, "gmail.send");
      expect(tickedScopes(unticked)).toEqual(["gmail.modify"]);
      expect(missingScopes(unticked, covered(unticked), toolSourceId(SEND.name))).toEqual([]);
      const neither = toggleScope(unticked, "gmail.modify");
      expect(missingScopes(neither, covered(neither), toolSourceId(SEND.name))).toEqual([
        "gmail.send",
      ]);
    });
  });
});

describe("scopeSetSource", () => {
  const set = {
    id: "9f2c",
    name: "Lecture seule",
    // `openid` is baseline, `gmail.gone` left the catalog: neither can be ticked.
    scopes: ["gmail.send", "openid", "gmail.gone", "gmail.compose"],
  };

  it("keeps the set's selectable scopes, in catalog order, under the set's id and name", () => {
    expect(scopeSetSource(choice(), set)).toEqual({
      id: scopeSetSourceId(set.id),
      label: "Lecture seule",
      scopes: ["gmail.compose", "gmail.send"],
    });
    expect(scopeSetSourceId(set.id)).toBe("set:9f2c");
  });

  it("is empty for a set whose scopes the dialog no longer offers", () => {
    expect(scopeSetSource(choice(), { ...set, scopes: ["openid", "gmail.gone"] }).scopes).toEqual(
      [],
    );
  });
});

describe("selectionFromScopes", () => {
  it("ticks by hand the selectable scopes among those given, without any source", () => {
    expect(selectionFromScopes(choice(), ["gmail.send", "openid", "gmail.gone"])).toEqual({
      manual: ["gmail.send"],
      dropped: [],
      sources: [],
    });
  });
});

describe("initialSelectionForRequest", () => {
  const target = {
    authKey: "google",
    manifest: { ...MANIFEST, default_tools: ["send_email"] } as IntegrationManifestView,
    choice: choice(),
    tools: [{ name: "send_email" }],
  };
  const set = { id: "9f2c", name: "Brouillons", scopes: ["gmail.compose", "openid"] };

  it("adds the requested set to the default connection, its scopes ticked and attributed to it", () => {
    const start = initialSelectionForRequest(target, set);
    expect(start.sources.map((s) => s.id)).toEqual([
      toolSourceId("send_email"),
      scopeSetSourceId(set.id),
    ]);
    expect(tickedScopes(start).sort()).toEqual(["gmail.compose", "gmail.send"]);
  });

  it("is the plain default connection when the set is not there", () => {
    expect(initialSelectionForRequest(target, undefined)).toEqual(initialSelection(target));
  });
});
