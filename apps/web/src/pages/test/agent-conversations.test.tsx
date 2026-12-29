// SPDX-License-Identifier: Apache-2.0

/** The « Conversations » tab of an agent: what it asks, what each line is called, and its renaming. */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import type { ConversationSummary, EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { AgentConversationsTab, AgentRunsTab } =
  await import("../../components/package-detail/agent-tabs.tsx");
const { RenameModal } = await import("../../components/rename-modal.tsx");
const { TableRowActions } = await import("../../components/table-row-actions.tsx");
const { inAcme, nameOf } = await import("../../test/mount-node.tsx");
const { continuing, makeConversation, makeRun, STARTED_AT } =
  await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { formatDateField } = await import("../../lib/format-date.ts");

await i18nReady;
await i18n.changeLanguage("fr");

/** Launches the agent and follows their own runs: neither its content nor anyone else's runs. */
const RUNNER = ["agents:run", "runs:read"];
const EVERY_RUN = ["agents:read", "runs:read", "runs:read-all"];
const START = formatDateField(STARTED_AT);

const line = (conversation: Partial<ConversationSummary>, over: Partial<EnrichedRun> = {}) =>
  makeRun({
    ...continuing(),
    id: "run_2",
    spaceId: "spc_a",
    userId: "usr_me",
    runOrigin: "platform",
    agent_name: "Veille",
    conversation: makeConversation(conversation),
    ...over,
  });

let rows: EnrichedRun[];
/** The queries of the run lists read, oldest first. */
let asked: Record<string, unknown>[];
let renamed: unknown[];
const { mount, spies } = inAcme(container);

beforeEach(() => {
  rows = [];
  asked = [];
  renamed = [];
  spies.push(
    spyOn(client, "GET").mockImplementation((async (
      path: string,
      { params }: { params: { query: Record<string, unknown> } },
    ) => {
      // What the page reads beside its list is not what is tested here.
      if (path !== "/api/runs") return new Promise(() => {});
      asked.push(params.query);
      const data = structuredClone(rows);
      return {
        data: { object: "list", data, total: data.length, hasMore: false },
        response: new Response(),
      };
    }) as never),
    spyOn(client, "PATCH").mockImplementation((async (path: string, init: object) => {
      renamed.push([path, init]);
      rows = rows.map((run) => ({
        ...run,
        conversation: { ...run.conversation!, title: "Contrat signé" },
      }));
      return { data: undefined, response: new Response(null, { status: 204 }) };
    }) as never),
  );
});

async function open(permissions: string[], search = "", Tab = AgentConversationsTab) {
  const page = await mount(
    <Tab packageId="@acme/reporter" />,
    [testSpace("spc_a", permissions), testSpace("spc_b", permissions)],
    `/o/acme/s/spc_a/agents/@acme/reporter${search}#conversations`,
  );
  return {
    ...page,
    /** The filters offered, each with the values it names. */
    filters: async () => {
      const shut = new Set(page.buttons());
      await page.press("Filtres");
      return page
        .buttons()
        .filter((button) => !shut.has(button))
        .map(({ textContent }) => textContent ?? "");
    },
    /** The link of the one line, by its whole name. */
    row: () => page.elements().find((at) => at.attributes.get("href")?.endsWith("/runs/run_2")),
  };
}

describe("what the tab asks", () => {
  it("is the agent's conversations, one line each, of the reader alone", async () => {
    for (const permissions of [RUNNER, EVERY_RUN]) {
      asked = [];
      await open(permissions);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({
        packageId: "@acme/reporter",
        in_conversation: true,
        fold: "conversation",
        user: "me",
      });
    }
  });

  it("is everyone's once a reader of every run picks « Tous »", async () => {
    const { filters } = await open(EVERY_RUN, "?agentConversationUser=all");
    expect(asked[0]).toMatchObject({ in_conversation: true });
    expect(asked[0]!.user).toBeUndefined();
    expect(await filters()).toContain("PérimètreTous");
  });

  it("stays the reader's own for a runner, who is offered no « Tous »", async () => {
    const { filters } = await open(RUNNER, "?agentConversationUser=all");
    expect(asked[0]!.user).toBe("me");
    expect((await filters()).join()).not.toContain("Périmètre");
  });

  it("offers no mode, which it is one of, and leaves the filters of Runs apart", async () => {
    const { filters } = await open(
      EVERY_RUN,
      "?agentRunMode=task&agentRunUser=me&agentRunStatus=failed",
    );
    expect(asked[0]).toMatchObject({ in_conversation: true });
    expect(asked[0]!.status).toBeUndefined();
    const offered = await filters();
    expect(offered).toContain("PérimètreMes runs");
    expect(offered.join()).not.toContain("Mode");
  });
});

describe("the search of the tab", () => {
  it("is of conversations, that of Runs of runs", async () => {
    const placeholder = async (Tab: typeof AgentRunsTab) => {
      const page = await open(RUNNER, "", Tab);
      const said = page.field()!.attributes.get("placeholder");
      page.unmount();
      return said;
    };
    expect(await placeholder(AgentConversationsTab)).toBe("Rechercher des conversations…");
    expect(await placeholder(AgentRunsTab)).toBe("Rechercher des runs…");
  });
});

describe("a line", () => {
  it("goes by the name of the conversation, its run's number under it", async () => {
    rows = [line({ title: "Contrat Dupont" })];
    const { text, row } = await open(RUNNER);
    expect(nameOf(row()!)).toBe("Contrat Dupont, 2 runs");
    expect(text()).toContain("Contrat Dupont");
    expect(text()).toContain(`#42 · ${START}`);
    expect(text()).toContain("2 runs");
  });

  it("goes by its agent and the run's number while it has none, said once", async () => {
    rows = [line({})];
    const { text, row } = await open(RUNNER);
    expect(nameOf(row()!)).toBe("Veille #42, 2 runs");
    expect(text().match(/#42/g)).toHaveLength(1);
    expect(text()).toContain(START);
  });

  it("says whose run it shows", async () => {
    rows = [line({ title: "Contrat Dupont" }, { userId: "usr_2", user_name: "Alice" })];
    const { text } = await open(EVERY_RUN, "?agentConversationUser=all");
    expect(text()).toContain("Alice");
  });

  it("CONTROL: keeps its number, and no menu, among the runs of the agent", async () => {
    rows = [line({ id: "cnv_1", title: "Contrat Dupont" })];
    const { text, row, propsOf } = await open(RUNNER, "", AgentRunsTab);
    expect(nameOf(row()!)).toBe("Run #42 (Veille), 2 runs");
    expect(text()).not.toContain("Contrat Dupont");
    expect(propsOf(TableRowActions)).toEqual([]);
  });
});

describe("renaming", () => {
  it("is offered to the person of the conversation alone", async () => {
    rows = [line({ id: "cnv_1", title: "Contrat Dupont" })];
    const mine = await open(RUNNER);
    const [menu] = mine.propsOf(TableRowActions);
    expect(menu!.menuLabel).toBe("Plus d’actions pour Contrat Dupont");
    expect(menu!.actions!.map(({ label }) => label)).toEqual(["Renommer"]);
    mine.unmount();

    rows = [line({ title: "Contrat Dupont" })];
    const theirs = await open(EVERY_RUN, "?agentConversationUser=all");
    expect(theirs.row()).toBeDefined();
    expect(theirs.propsOf(TableRowActions)).toEqual([]);
  });

  it("writes the name in the run's space, and the line follows", async () => {
    rows = [line({ id: "cnv_1", title: "Contrat Dupont" }, { spaceId: "spc_b" })];
    const page = await open(RUNNER);
    const [modal] = page.propsOf(RenameModal);
    expect(modal).toMatchObject({ value: "Contrat Dupont", title: "Renommer la conversation" });
    await act(async () => modal!.onSave("Contrat signé"));
    await page.settle();
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).toMatchObject([
      "/api/conversations/{id}",
      {
        params: { path: { id: "cnv_1" }, header: { "X-Space-Id": "spc_b" } },
        body: { title: "Contrat signé" },
      },
    ]);
    expect(asked).toHaveLength(2);
    expect(nameOf(page.row()!)).toBe("Contrat signé, 2 runs");
  });
});

describe("with no conversation", () => {
  it("says how one begins, and that filters hide some when they do", async () => {
    const empty = await open(RUNNER);
    expect(empty.text()).toContain("Vous n’avez aucune conversation avec cet agent");
    expect(empty.text()).toContain("quand vous répondez à l’un de vos runs");
    empty.unmount();
    const filtered = await open(RUNNER, "?agentConversationStatus=failed");
    expect(filtered.text()).toContain("Aucun run ne correspond à ces filtres");
  });
});
