// SPDX-License-Identifier: Apache-2.0

/** The band on the composer and the panel's toggle, over the runs a conversation has going. */

import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { ConversationSidebarAction } from "./conversation-sidebar-state.ts";

const container = installPlainDocument();
installSpaStorage();

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const mounted = await import("../../test/mount-node.tsx");
const { render } = await import("../../test/render.tsx");
const { makeRun } = await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { RunningAgentsBand } = await import("./running-agents-band.tsx");
const { ConversationContextToggle } = await import("./conversation-sidebar.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents"]);

let cleanup = () => {};
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterEach(() => cleanup());

async function mountBand(names: string[], permissions = ["chat:read", "runs:read"]) {
  const runs = names.map((name, index) =>
    makeRun({
      id: `run_${name}`,
      packageId: `@acme/${name}`,
      agent_name: name,
      status: "running",
      started_at: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
      spaceId: "spc_a",
      sub_runs: null,
    }),
  );
  const queries: unknown[] = [];
  const get = spyOn(client, "GET").mockImplementation((async (
    path: string,
    { params }: { params: { query?: unknown } },
  ) => {
    const isRuns = path === "/api/orgs/{orgId}/runs";
    if (isRuns) queries.push(params.query);
    const data = isRuns ? runs : [];
    return { data: { object: "list", data, hasMore: false }, response: new Response() };
  }) as never);
  const actions: ConversationSidebarAction[] = [];
  const band = await mounted.mountNode(
    container(),
    <RunningAgentsBand
      conversationId="chs_1"
      count={names.length}
      dispatch={(action) => actions.push(action)}
    />,
    [testSpace("spc_a", permissions)],
  );
  cleanup = () => {
    band.unmount();
    get.mockRestore();
    cleanup = () => {};
  };
  for (let idle = 0; idle < 5; idle += 1) {
    await act(() => Bun.sleep(1));
    if (band.queryClient.isFetching()) idle = 0;
  }
  return { ...band, actions, queries };
}

describe("the band on the composer", () => {
  it("says how many agents go and since the first one, their lines folded", async () => {
    const band = await mountBand(["veille", "rapport"]);
    expect(band.text()).toContain("2 agents en cours");
    expect(band.text()).toMatch(/2\s+min/);
    expect(band.text()).not.toContain("rapport");
    expect(band.queries).toEqual([
      { chat_session_id: "chs_1", status: ["pending", "running"], limit: 50 },
    ]);
  });

  it("unfolds three agents, each opening its page, then leads to the panel's tab", async () => {
    const band = await mountBand(["un", "deux", "trois", "quatre"]);
    await band.press("Détails");
    const opens = band.buttons().filter(({ attributes }) => attributes.has("aria-describedby"));
    expect(opens).toHaveLength(3);
    await band.press(mounted.nameOf(opens[0]!));
    await band.press("Voir les 4 agents");
    expect(band.actions).toEqual([
      { type: "show-page", page: { kind: "agent", id: "run_un" } },
      { type: "select-tab", tab: "agents" },
    ]);
  });

  it("offers no detail to who reads no run", async () => {
    const band = await mountBand(["un"], ["chat:read"]);
    expect(band.text()).toBe("1 agent en cours");
    expect(band.queries).toEqual([]);
  });
});

describe("the context panel's toggle", () => {
  const toggle = (expanded: boolean, activeRuns: number) =>
    render(
      <ConversationContextToggle expanded={expanded} activeRuns={activeRuns} dispatch={() => {}} />,
    );

  it("counts the agents that go while the panel is closed", () => {
    expect(toggle(false, 3)).toContain('aria-label="Afficher le contexte · 3 agents en cours"');
    expect(toggle(false, 0)).toContain('aria-label="Afficher le contexte"');
    expect(toggle(true, 3)).toContain('aria-label="Masquer le contexte"');
  });
});
