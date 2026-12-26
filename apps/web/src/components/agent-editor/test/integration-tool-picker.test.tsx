// SPDX-License-Identifier: Apache-2.0

/**
 * The "required" switch of an integration dependency renders for every
 * integration — whatever its catalog, and before its detail has loaded — and
 * reflects the entry's `required` flag. Plus the scopes the panel shows as
 * inferred, which are the ones a run requires.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { useState } from "react";
import { QueryClient } from "@tanstack/react-query";
import { APPSTRATE_TOOL_NAMES } from "@appstrate/core/integration";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { $api, client } from "../../../api/client.ts";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { inAcme } from "../../../test/mount-node.tsx";
import { render } from "../../../test/render.tsx";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { IntegrationToolPicker } from "../integration-tool-picker.tsx";
import type { ResourceEntry } from "../types.ts";

const { mount, spies } = inAcme(installPlainDocument());

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const ID = "@acme/gmail";

const detailKey = (spaceId?: string, packageId = ID) =>
  $api.queryOptions("get", "/api/integrations/{packageId}", {
    params: {
      path: { packageId },
      header: { "X-Org-Id": spaceId && "org_1", "X-Space-Id": spaceId },
    },
  }).queryKey;

/** Seeds the integration's detail, read in `spaceId` (unscoped without one). */
function seedDetail(
  qc: QueryClient,
  overrides: Record<string, unknown>,
  spaceId?: string,
  packageId = ID,
): QueryClient {
  qc.setQueryData(detailKey(spaceId, packageId), {
    manifest: { auths: {} },
    auths: [],
    active: true,
    allow_undeclared_tools: false,
    tool_catalog: [],
    ...overrides,
  });
  return qc;
}

/** A member of « Atelier » (`spc_a`, the working space) and « Équipe Léa » (`spc_lea`). */
const memberClient = () =>
  memberSpaceClient([
    testSpace("spc_a", ["integrations:read"]),
    testSpace("spc_lea", ["integrations:read"], "Équipe Léa"),
  ]);

/** The picker over `entry`; `inSpace` renders it for that member, reading `spaceId`. */
function renderPicker(
  entry: Partial<ResourceEntry>,
  options: { queryClient?: QueryClient; inSpace?: boolean; spaceId?: string } = {},
): string {
  const node = (
    <IntegrationToolPicker
      packageId={ID}
      spaceId={options.spaceId}
      homeSpaceId={null}
      entry={{ id: ID, version: "*", ...entry }}
      onChange={() => {}}
    />
  );
  return options.inSpace
    ? renderInSpace(node, { queryClient: options.queryClient ?? memberClient(), spanning: false })
    : render(node, { queryClient: options.queryClient });
}

describe("IntegrationToolPicker — required switch", () => {
  it("renders even when the integration detail is unavailable", () => {
    const html = renderPicker({});
    expect(html).toContain(`integ-required-${ID}`);
    expect(html).toContain(i18n.t("settings:agentEditor.integrations.required.label"));
    expect(html).toContain(i18n.t("settings:agentEditor.integrations.tools.detailUnavailable"));
  });

  it("is not offered for the platform's own integration, which binds no connection", () => {
    const id = "@appstrate/platform";
    const html = render(
      <IntegrationToolPicker
        packageId={id}
        homeSpaceId={null}
        entry={{ id, version: "^1.0.0", tools: [] }}
        onChange={() => {}}
      />,
    );
    expect(html).not.toContain(`integ-required-${id}`);
  });

  it("is checked only for an entry marked required", () => {
    expect(renderPicker({ required: true })).toContain('data-checked=""');
    expect(renderPicker({})).not.toContain('data-checked=""');
  });
});

// A run infers scopes from the effective tool selection: tools inherited from the integration's
// `default_tools` count like a written list, and a `"*"`, written or inherited, counts every tool
// the manifest declares a policy for.
describe("IntegrationToolPicker — inferred scopes", () => {
  const INFERRED = `data-testid="integ-inferred-scope-${ID}-search.read"`;
  const WILDCARD_NOTICE = i18n.t("settings:agentEditor.integrations.wildcard.scopesNotice");

  /** The picker over an integration whose `search` tool requires `search.read`. */
  function renderOver(
    entry: Partial<ResourceEntry>,
    defaultTools?: string[] | "*",
    status: "available" | "blocked" = "available",
  ): string {
    const queryClient = seedDetail(new QueryClient(), {
      manifest: {
        auths: {
          primary: {
            type: "oauth2",
            required_scopes: ["base"],
            scope_catalog: [
              { value: "base", label: "Base" },
              { value: "search.read", label: "Search" },
              { value: "extra", label: "Extra" },
            ],
          },
        },
        ...(defaultTools !== undefined ? { default_tools: defaultTools } : {}),
        tools_policy: { search: { required_scopes: { primary: ["search.read"] } } },
      },
      allow_undeclared_tools: true,
      tool_catalog: [
        { name: "search", status, policy: { required_scopes: { primary: ["search.read"] } } },
      ],
    });
    return renderPicker(entry, { queryClient });
  }

  it("shows the scopes of the tools the agent selects", () => {
    expect(renderOver({ tools: ["search"] })).toContain(INFERRED);
    expect(renderOver({ tools: ["search"] }, "*")).toContain(INFERRED);
  });

  it("infers no scope from a tool blocked in the space, picked or under the wildcard", () => {
    expect(renderOver({ tools: ["search"] }, undefined, "blocked")).not.toContain(INFERRED);
    expect(renderOver({ tools: "*" }, undefined, "blocked")).not.toContain(INFERRED);
  });

  it("shows the scopes of tools inherited from `default_tools`, which stay shown as selected", () => {
    const html = renderOver({}, ["search"]);
    expect(html).toContain('data-checked=""');
    expect(html).toContain(INFERRED);
    // The agent's explicit scopes come on top of the inferred ones.
    const pinned = renderOver({ scopes: ["extra"] }, ["search"]);
    expect(pinned).toContain(`data-testid="integ-pinned-scope-${ID}-extra"`);
    expect(pinned).toContain(INFERRED);
  });

  it('infers the scopes of every declared tool for a `"*"`, inherited as written', () => {
    for (const html of [renderOver({ tools: "*" }), renderOver({}, "*")]) {
      expect(html).toContain(WILDCARD_NOTICE);
      expect(html).toContain(INFERRED);
    }
    expect(renderOver({ tools: ["search"] })).not.toContain(WILDCARD_NOTICE);
  });

  it("keeps the wildcard choice and its scope notice available without any catalog", () => {
    for (const selected of [false, true]) {
      const html = renderPicker(
        { tools: selected ? "*" : [] },
        { queryClient: seedDetail(new QueryClient(), { allow_undeclared_tools: true }) },
      );
      expect(html).toContain(`integ-wildcard-${ID}`);
      expect(html.includes(WILDCARD_NOTICE)).toBe(selected);
      expect(html.includes('data-checked=""')).toBe(selected);
    }
  });
});

// A tool the space cannot serve (absent from the server, awaiting approval, blocked) is greyed and
// cannot be added; one already selected stays selected and says it will not be there at launch.
describe("IntegrationToolPicker — tool status", () => {
  // The reader is in « Atelier »; `spaceName` reads the statuses in the space « Équipe Léa ».
  function renderOver(tools: string[], spaceName?: string): string {
    const spaceId = spaceName ? "spc_lea" : "spc_a";
    const base = { modified: false, fingerprint: null, origin: "declared" };
    const queryClient = seedDetail(
      memberClient(),
      {
        tool_snapshot: { listed_at: "2026-11-20T10:00:00.000Z" },
        tool_catalog: [
          { ...base, name: "ok_tool", status: "available" },
          { ...base, name: "gone_tool", status: "missing" },
          { ...base, name: "new_tool", status: "pending", origin: "listed" },
          { ...base, name: "no_tool", status: "blocked", modified: true },
        ],
      },
      spaceId,
    );
    return renderPicker(
      { tools },
      { queryClient, inSpace: true, spaceId: spaceName ? spaceId : undefined },
    );
  }

  it("names the space the statuses are read in when it is not the current one", () => {
    const html = renderOver([], "Équipe Léa");
    // A tool waits for the organization, whatever the space: only a block names it.
    expect(html).toContain(">En attente de la décision de l’organisation<");
    expect(html).toContain(">Bloqué dans Équipe Léa<");
    expect(renderOver([])).toContain(">Bloqué dans cet espace<");
  });

  it("shows the reason of each unusable tool and disables adding it", () => {
    const html = renderOver([]);
    expect(html).toContain(">En attente de la décision de l’organisation<");
    expect(html).toContain(">Bloqué dans cet espace<");
    expect(html).toContain(">Absent du serveur à la dernière lecture (");
    // A blocked tool's moved definition changes nothing: its block decides, and says so alone.
    expect(html).not.toContain(i18n.t("agents:packageTools.modified"));
    const disabled = (name: string) =>
      html
        .match(new RegExp(`<button[^>]*aria-label="Sélectionner ${name}"[^>]*>`))?.[0]
        ?.includes('disabled=""');
    // missing, pending, blocked: not addable; the usable one is.
    expect(["gone_tool", "new_tool", "no_tool"].map(disabled)).toEqual([true, true, true]);
    expect(disabled("ok_tool")).toBe(false);
    expect(html).not.toContain("tool-warning-");
  });

  it("keeps a selected unusable tool selected, with a warning", () => {
    const html = renderOver(["gone_tool"]);
    expect(html).toContain("tool-warning-gone_tool");
    expect(html).toContain(i18n.t("agents:packageTools.unavailableSelected"));
    expect(html).not.toContain("tool-warning-ok_tool");
  });
});

// A tool with no declared permission is flagged only on an OAuth integration, the one that asks
// for scopes, whatever the tool's origin.
describe("IntegrationToolPicker — unknown permissions", () => {
  function renderWith(authType: string, origin = "approved"): string {
    const queryClient = seedDetail(new QueryClient(), {
      auths: [{ auth_key: "primary", type: authType, connections: [] }],
      tool_catalog: [
        { name: "extra", status: "available", origin, modified: false, fingerprint: "f" },
      ],
    });
    return renderPicker({ tools: [] }, { queryClient });
  }

  it("flags them on an OAuth integration only", () => {
    const flag = i18n.t("agents:packageTools.scopesUnknown");
    expect(renderWith("oauth2")).toContain(flag);
    expect(renderWith("api_key")).not.toContain(flag);
    expect(renderWith("oauth2", "declared")).toContain(flag);
  });
});

describe("IntegrationToolPicker — a blocked api_call", () => {
  function renderOver(tools: string[], blockLevel: "space" | "organization" = "space"): string {
    const queryClient = seedDetail(
      memberClient(),
      {
        manifest: {
          auths: { primary: { type: "api_key" } },
          _meta: { "dev.appstrate/api": { auths: { primary: {} } } },
        },
        tool_catalog: [
          {
            name: "api_call",
            status: "blocked",
            block_level: blockLevel,
            origin: "declared",
            modified: false,
            fingerprint: null,
          },
        ],
      },
      "spc_a",
    );
    return renderPicker({ tools }, { queryClient, inSpace: true });
  }

  /** The api_call checkbox's own tag (its classes name `disabled:` variants, not the attribute). */
  const apiCallTag = (html: string) =>
    /<button[^>]*data-testid="integ-apicall-@acme\/gmail"[^>]*>/.exec(html)?.[0] ?? "";

  it("says the space blocks it and cannot be added, but a kept selection stays", () => {
    const fresh = renderOver([]);
    expect(fresh).toContain('data-testid="tool-reason-api_call"');
    expect(fresh).toContain("Bloqué dans cet espace");
    expect(apiCallTag(fresh)).toContain(' disabled=""');
    const kept = renderOver(["api_call"]);
    expect(kept).toContain("Bloqué dans cet espace");
    expect(apiCallTag(kept)).not.toBe("");
    expect(apiCallTag(kept)).not.toContain(' disabled=""');
  });

  it("says the organization blocks it without naming a space it could be lifted in", () => {
    const html = renderOver([], "organization");
    expect(html).toContain(i18n.t("agents:packageTools.reason.blockedByOrganization"));
    expect(html).not.toContain("Bloqué dans cet espace");
  });
});

describe("IntegrationToolPicker — API access", () => {
  function renderOver(entry: Partial<ResourceEntry>): string {
    const queryClient = seedDetail(new QueryClient(), {
      manifest: {
        auths: { primary: { type: "api_key" } },
        _meta: { "dev.appstrate/api": { auths: { primary: {} } } },
      },
      allow_undeclared_tools: true,
      tool_catalog: [{ name: "api_call", origin: "declared" }],
    });
    return renderPicker(entry, { queryClient });
  }

  const FIELD = 'data-testid="api-access"';
  const radio = (html: string, mode: string) =>
    new RegExp(`<button[^>]*data-testid="api-access-${mode}"[^>]*>`).exec(html)?.[0] ?? "";
  const error = (kind: string) => i18n.t(`settings:agentEditor.integrations.apiAccess.${kind}`);

  it("is offered once, only while the agent gets api_call, wildcard included", () => {
    expect(renderOver({ tools: [] })).not.toContain(FIELD);
    expect(renderOver({ tools: [], api_access: { methods: ["GET"] } })).not.toContain(FIELD);
    for (const tools of [["api_call"], "*" as const]) {
      expect(renderOver({ tools }).split(FIELD)).toHaveLength(2);
    }
  });

  it("shows no limit, read only, or a custom one", () => {
    const shown = (api_access: ResourceEntry["api_access"], mode: string) =>
      radio(renderOver({ tools: ["api_call"], api_access }), mode).includes('data-checked=""');
    expect(shown(undefined, "full")).toBe(true);
    expect(shown({ methods: ["GET", "HEAD"] }, "readOnly")).toBe(true);
    expect(shown({ methods: ["POST"] }, "custom")).toBe(true);
  });

  it("shows an unreadable limit as custom with its error, never as no limit", () => {
    const html = renderOver({ tools: ["api_call"], api_access: { methods: [], uris: [] } });
    expect(radio(html, "custom")).toContain('data-checked=""');
    expect(radio(html, "full")).not.toContain('data-checked=""');
    expect(html).toContain(error("error.unreadable"));
  });

  it("ties an invalid URL's error to its field", () => {
    const html = renderOver({ tools: ["api_call"], api_access: { uris: ["nope"] } });
    const id = /<p id="([^"]+)" role="alert"/.exec(html)?.[1];
    expect(id).toBeDefined();
    const input = /<input[^>]*value="nope"[^>]*>/.exec(html)?.[0];
    expect(input).toContain('aria-invalid="true"');
    expect(input).toContain(`aria-describedby="${id}"`);
  });
});

// The tools that act in Appstrate with the person's rights: apart from the platform's others, never
// taken by « Tout sélectionner », and given only to an agent of the reader's own personal space.
describe("IntegrationToolPicker — the tools acting in Appstrate", () => {
  const PLATFORM = "@appstrate/platform";
  const MINE = { ...testSpace("spc_me", ["integrations:read"]), personal: true };
  const TEAM = testSpace("spc_a", ["integrations:read"]);
  const available = { status: "available", origin: "declared", modified: false };
  const CATALOG = [
    { ...available, name: "log", description: "Send a progress message" },
    { ...available, name: "start_run" },
    { ...available, name: "search", description: "The English text the model reads" },
    { ...available, name: "invoke_operation" },
  ];

  const seeded = (toolCatalog: unknown[] = CATALOG, packageId = PLATFORM) =>
    seedDetail(memberSpaceClient([TEAM, MINE]), { tool_catalog: toolCatalog }, "spc_a", packageId);

  const platform = (tools?: string[]): ResourceEntry => ({
    id: PLATFORM,
    version: "^1.0.0",
    tools,
  });
  const renderAt = (homeSpaceId: string | null, queryClient = seeded(), entry = platform([])) =>
    renderInSpace(
      <IntegrationToolPicker
        packageId={entry.id}
        homeSpaceId={homeSpaceId}
        entry={entry}
        onChange={() => {}}
      />,
      { queryClient, spanning: false },
    );

  const GROUP = 'data-testid="appstrate-tools"';
  const NO_EFFECT = 'data-testid="appstrate-tools-no-effect"';
  const boxTag = (html: string, name: string) =>
    new RegExp(`<button[^>]*data-testid="appstrate-tool-${name}"[^>]*>`).exec(html)?.[0] ?? "";

  it("stand in a group of their own, in plain words, with who gets them", () => {
    const [table, group] = renderAt("spc_me").split(GROUP);
    expect(table).toContain("Sélectionner log");
    expect(table).toContain("Sélectionner start_run");
    expect(table).not.toContain("Sélectionner search");
    expect(group).toContain(i18n.t("settings:agentEditor.integrations.appstrateTools.title"));
    expect(group).toContain("avec vos droits");
    expect(group).toContain("« Mon espace »");
    expect(group).toContain(
      i18n
        .t("settings:agentEditor.integrations.appstrateTools.tool.search.description")
        .slice(0, 20),
    );
    expect(group).not.toContain("The English text the model reads");
    // Only what the catalog serves.
    expect(boxTag(group!, "invoke_operation")).not.toBe("");
    expect(boxTag(group!, "get_me")).toBe("");
  });

  it("each have a title and a description", () => {
    const keys = APPSTRATE_TOOL_NAMES.flatMap((name) =>
      ["title", "description"].map(
        (part) => `settings:agentEditor.integrations.appstrateTools.tool.${name}.${part}`,
      ),
    );
    expect(keys.filter((key) => !i18n.exists(key))).toEqual([]);
  });

  it("say they have no effect outside the reader's personal space, and stay selectable", () => {
    expect(renderAt("spc_me")).not.toContain(NO_EFFECT);
    for (const home of ["spc_a", null]) {
      const html = renderAt(home);
      expect(html).toContain(NO_EFFECT);
      expect(boxTag(html, "search")).not.toContain(' disabled=""');
    }
  });

  it("are not offered by a catalog without them, nor by another integration's tool of that name", () => {
    expect(renderAt("spc_me", seeded(CATALOG.slice(0, 2)))).not.toContain(GROUP);
    const other = renderAt("spc_me", seeded(CATALOG, ID), { id: ID, version: "*", tools: [] });
    expect(other).not.toContain(GROUP);
    expect(other).toContain("Sélectionner search");
  });

  it("cannot be added where they are blocked, and a kept one can be removed", () => {
    const blocked = CATALOG.map((tool) => ({ ...tool, status: "blocked", block_level: "space" }));
    expect(boxTag(renderAt("spc_me", seeded(blocked)), "search")).toContain(' disabled=""');
    const kept = renderAt("spc_me", seeded(blocked), platform(["search"]));
    expect(boxTag(kept, "search")).not.toContain(' disabled=""');
    expect(kept).toContain('data-testid="tool-reason-search"');
  });
});

// An agent stops to ask, and its run waits for a person, only when its author chose it.
describe("IntegrationToolPicker — the question tool", () => {
  const PLATFORM = "@appstrate/platform";
  const TEAM = testSpace("spc_a", ["integrations:read"]);
  const available = { status: "available", origin: "declared", modified: false };
  const ASK = { ...available, name: "ask_user", description: "The English text the model reads" };
  const detail = (ask: object = ASK) => ({
    manifest: { auths: {}, default_tools: ["log"] },
    auths: [],
    active: true,
    allow_undeclared_tools: false,
    tool_catalog: [{ ...available, name: "log" }, { ...available, name: "start_run" }, ask],
  });
  const boxTag = (html: string) =>
    /<button[^>]*data-testid="ask-user-tool"[^>]*>/.exec(html)?.[0] ?? "";
  const renderOver = (tools?: string[], ask?: object, id = PLATFORM) =>
    renderInSpace(
      <IntegrationToolPicker
        packageId={id}
        homeSpaceId="spc_a"
        entry={{ id, version: "^1.0.0", tools }}
        onChange={() => {}}
      />,
      {
        queryClient: seedDetail(memberSpaceClient([TEAM]), detail(ask), "spc_a", id),
        spanning: false,
      },
    );

  /** The picker mounted over `tools`, and the selection its reader makes. */
  async function open(tools?: string[]) {
    spies.push(
      spyOn(client, "GET").mockImplementation((async () => ({
        data: detail(),
        response: new Response(),
      })) as never),
    );
    let selection: ResourceEntry["tools"];
    function Host() {
      const [entry, setEntry] = useState<ResourceEntry>({ id: PLATFORM, version: "^1.0.0", tools });
      selection = entry.tools;
      return (
        <IntegrationToolPicker
          packageId={PLATFORM}
          homeSpaceId="spc_a"
          entry={entry}
          onChange={setEntry}
        />
      );
    }
    const drawn = await mount(<Host />, [TEAM]);
    const button = (name: string) => drawn.buttons().find((node) => node.textContent === name)!;
    return {
      ...drawn,
      selection: () => selection,
      disabled: (name: string) => button(name).attributes.has("disabled"),
    };
  }

  it("has a row of its own that says the run may wait, whatever launched it", () => {
    const html = renderOver([]);
    expect(html).not.toContain("Sélectionner ask_user");
    expect(html).not.toContain("The English text the model reads");
    expect(html).toContain(">Poser des questions");
    expect(html).toContain("quelle que soit la façon dont il a été lancé");
    expect(boxTag(html)).not.toContain('data-checked=""');
    expect(boxTag(renderOver(["ask_user"]))).toContain('data-checked=""');
  });

  it("is not selected with the integration's default tools", () => {
    expect(boxTag(renderOver(undefined))).not.toContain('data-checked=""');
  });

  it("is never taken nor dropped by a bulk action, which counts all selected without it", async () => {
    const without = await open([]);
    await without.press("Tout sélectionner");
    expect(without.selection()).toEqual(["log", "start_run"]);
    expect(without.disabled("Tout sélectionner")).toBe(true);

    const kept = await open(["ask_user"]);
    expect(kept.disabled("Tout désélectionner")).toBe(true);
    await kept.press("Tout sélectionner");
    expect(kept.selection()).toEqual(["ask_user", "log", "start_run"]);
    await kept.press("Tout désélectionner");
    expect(kept.selection()).toEqual(["ask_user"]);
  });

  it("cannot be added where the space blocks it, and a kept one can be removed", () => {
    const blocked = { ...ASK, status: "blocked", block_level: "space" };
    const fresh = renderOver([], blocked);
    expect(boxTag(fresh)).toContain(' disabled=""');
    expect(fresh).toContain('data-testid="tool-reason-ask_user"');
    expect(boxTag(renderOver(["ask_user"], blocked))).not.toContain(' disabled=""');
  });

  it("is another integration's plain tool under the same name", () => {
    const html = renderOver([], ASK, ID);
    expect(boxTag(html)).toBe("");
    expect(html).toContain("Sélectionner ask_user");
  });
});
