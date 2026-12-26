// SPDX-License-Identifier: Apache-2.0

/**
 * A run's page when the run is a turn of a conversation: what its head says and leads to, what
 * « Relancer » sends. Mounted for real over a fake API: the head is a portal, which a static render
 * leaves out.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Route, Routes } from "react-router";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { HeaderSlotOutlet, ShellFrameProvider } =
  await import("../../components/shell-header-slots.tsx");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { breadcrumbStore } = await import("../../stores/breadcrumb-store.ts");
const { authStore } = await import("../../stores/auth-store.ts");
const { mountNode, nameOf } = await import("../../test/mount-node.tsx");
const { continuing, makeConversation, makeRun } = await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { libraryItem } = await import("../../test/library-item.ts");
const { RunDetailPage } = await import("../run-detail.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const AGENT = {
  id: "@acme/reporter",
  source: "local",
  display_name: "Rapport trimestriel",
  active: true,
  home_writable: true,
  space_ids: ["spc_a"],
  dependencies: { skills: [], integrations: [] },
  input: { schema: { type: "object", properties: {} }, in_force: { values: {} } },
  manifest: {},
};
const run = (over: Partial<EnrichedRun> = {}) =>
  makeRun({
    id: "run_2",
    spaceId: "spc_a",
    userId: "usr_me",
    runOrigin: "platform",
    version_ref: "1.0.0",
    origin_run_id: null,
    origin_run: null,
    root_run_id: null,
    previous_response_id: null,
    conversation_id: null,
    ...over,
  });
const TURN = continuing({ id: "run_1" });

const list = (data: unknown[]) => ({ object: "list", data, total: data.length, hasMore: false });
let post: ReturnType<typeof spyOn>;
let leave = () => {};
const slugs = orgSlugStore.getState();
const auth = authStore.getState();
const realFetch = globalThis.fetch;
beforeAll(() => {
  orgSlugStore.setState({ ids: { acme: "org_1" } });
  authStore.setState({ user: { id: "usr_me", email: "me@acme.test", emailVerified: true } });
});
afterAll(() => {
  orgSlugStore.setState(slugs, true);
  authStore.setState(auth, true);
});
beforeEach(() => {
  // The transcript's stream stays open, silent.
  globalThis.fetch = (() => new Promise(() => {})) as unknown as typeof fetch;
  post = spyOn(client, "POST").mockImplementation((async () => new Promise(() => {})) as never);
});
afterEach(() => {
  leave();
  leave = () => {};
  post.mockRestore();
  globalThis.fetch = realFetch;
});

/** The runs the page read, by the routes of one run. */
let read: string[] = [];
/** The agents of the organization's library. */
let library: ReturnType<typeof libraryItem>[] = [];

/** The page of `shown`, answered, for a member of `permissions` in its space. */
async function page(
  shown: EnrichedRun,
  permissions = ["runs:read", "agents:read", "agents:run"],
  agent: Partial<typeof AGENT> = {},
  transcript: PublicTranscriptEntry[] = [],
  tab = "",
) {
  leave();
  read = [];
  const runs = [shown, run({ id: "run_3", runNumber: 43 })];
  const get = spyOn(client, "GET").mockImplementation((async (
    path: string,
    { params }: { params: { path?: { id?: string }; query?: Record<string, unknown> } },
  ) => {
    if (path.endsWith("/runs/{id}")) read.push(params.path!.id!);
    return {
      data: path.endsWith("/runs/{id}")
        ? structuredClone(runs.find(({ id }) => id === params.path?.id))
        : path === "/api/packages/agents/{scope}/{name}"
          ? { ...AGENT, ...agent }
          : path === "/api/runs/{id}/transcript"
            ? list(transcript)
            : path === "/api/library"
              ? { object: "library", spaces: [], packages: { agent: library } }
              : list(params.query?.previous_response_id === "run_2" ? [runs[1]] : []),
      response: new Response(),
    };
  }) as never);
  const mounted = await mountNode(
    container(),
    <ShellFrameProvider>
      <HeaderSlotOutlet slot="lead" />
      <HeaderSlotOutlet slot="actions" />
      <Routes>
        <Route
          path="/o/:org/s/:space/agents/:scope/:name/runs/:runId"
          element={<RunDetailPage />}
        />
      </Routes>
    </ShellFrameProvider>,
    [testSpace("spc_a", permissions)],
    `/o/acme/s/spc_a/agents/${AGENT.id}/runs/${shown.id}${tab}`,
  );
  leave = () => {
    mounted.unmount();
    get.mockRestore();
  };
  for (let turn = 0, idle = 0; idle < 5 && turn < 500; turn += 1) {
    await act(() => Bun.sleep(1));
    idle = mounted.queryClient.isFetching() ? 0 : idle + 1;
  }
  return mounted;
}

const rerun = (mounted: Awaited<ReturnType<typeof page>>) =>
  mounted.buttons().find((button) => nameOf(button) === "Relancer")!;
/** The launches sent, as the API receives them. */
const launches = () =>
  (post.mock.calls as unknown as [string, { params: { query: object }; body: object }][])
    .filter(([path]) => path === "/api/agents/{scope}/{name}/run")
    .map(([, { params, body }]) => ({ ...params.query, ...body }));

describe("the head of a run's page", () => {
  const conversations = (mounted: Awaited<ReturnType<typeof page>>) =>
    mounted
      .elements()
      .filter((element) => element.tagName === "A")
      .map((link) => link.attributes.get("href")!)
      .filter((href) => href.includes("/conversations/"));

  it("leads to the conversation the run is a message of, on that run, a sub-run's too", async () => {
    const conversation = makeConversation();
    for (const [over, id] of [
      [{ ...TURN, conversation }, "run_1"],
      [{ ...TURN, conversation, origin_run_id: "run_p", root_run_id: "run_p" }, "run_1"],
      // The message that opened it, whose id is the conversation's.
      [{ conversation: makeConversation({ total: 1 }) }, "run_2"],
    ] as const) {
      const mounted = await page(run(over));
      expect(conversations(mounted)).toEqual([
        `/o/acme/s/spc_a/runs/conversations/${id}?message=run_2`,
      ]);
      expect(mounted.text()).not.toContain("Poursuit");
    }
  });

  it("leads back to My assistant for a run of the reader's own, else to the agents", async () => {
    library = [libraryItem({ id: AGENT.id, home_space_id: "spc_a", is_assistant: true })];
    await page(run());
    expect(breadcrumbStore.getState().entries[0]?.label).toBe("Mon assistant");
    library = [];
    await page(run());
    expect(breadcrumbStore.getState().entries[0]?.href).toBe("/o/acme/s/spc_a/agents");
  });

  it("says nothing of a conversation for a run in none", async () => {
    expect(conversations(await page(run({ id: "run_9" })))).toEqual([]);
  });
});

describe("the transcript of a run's page", () => {
  it("is followed live only while the run goes", async () => {
    const entry = {
      ...{ id: "0", turn_id: "run_2", kind: "message", role: "assistant" },
      parts: [{ type: "text", content: "Bonjour" }],
    } as PublicTranscriptEntry;
    const opened = async (status: EnrichedRun["status"]) => {
      const streams: string[] = [];
      globalThis.fetch = ((url: string) => {
        streams.push(url);
        return new Promise(() => {});
      }) as unknown as typeof fetch;
      const mounted = await page(run({ status }), undefined, undefined, [entry], "#journal");
      expect(mounted.text()).toContain("Bonjour");
      return streams.filter((url) => url.includes("/realtime/transcript"));
    };
    expect(await opened("success")).toEqual([]);
    expect(await opened("running")).toHaveLength(1);
  });
});

describe("the way from a run's page to the chat", () => {
  it("is « Répondre » where the server says the reader may: a new conversation opens", async () => {
    for (const over of [{}, { can_reply: false }]) {
      const closed = await page({ ...run(), ...over });
      expect(closed.buttons().map(nameOf)).not.toContain("Répondre");
    }
    post.mockResolvedValue({ data: { id: "chs_new" }, response: new Response() });
    const mounted = await page({ ...run(), can_reply: true });
    await mounted.press("Répondre");
    await act(() => Bun.sleep(5));
    expect(post.mock.calls).toEqual([
      [
        "/api/orgs/{orgId}/chat/sessions",
        { params: { path: { orgId: "org_1" } }, body: { reply_to_run_id: "run_2" } },
      ],
    ] as never);
    expect(mounted.address()).toBe("/o/acme/s/all/chat/chs_new");
  });

  it("is a message's conversation, in place of « Relancer »", async () => {
    const mounted = await page(run({ message_session_id: "chs_1" }));
    const links = mounted
      .elements()
      .filter((node) => node.attributes.get("title") === "Conversation");
    const opened = links.map((link) => link.attributes.get("href"));
    expect(opened).toEqual(["/o/acme/s/all/chat/chs_1"]);
    expect(mounted.text()).toContain("Message du chat");
    expect(rerun(mounted)).toBeUndefined();
  });
});

describe("the page of a message still running", () => {
  /** The run's own stream, the one a message's frames reach, saying it ended. */
  const ends = (id: string) => {
    const update = {
      operation: "UPDATE",
      id,
      packageId: AGENT.id,
      status: "success",
      userId: "usr_me",
      endUserId: null,
      orgId: "org_1",
      spaceId: "spc_a",
      scheduleId: null,
      rootRunId: null,
      previousResponseId: null,
      conversationId: null,
      error: null,
      modelError: null,
      startedAt: null,
      completedAt: "2026-12-26T08:00:42.000Z",
      duration: 42_000,
    };
    return new Response(`event: run_update\ndata: ${JSON.stringify(update)}\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  };

  it("leaves « en cours » by itself, and reads again what the end settled", async () => {
    let end = () => {};
    globalThis.fetch = ((url: string) =>
      new Promise((resolve) => {
        if (String(url).startsWith("/api/realtime/runs/run_2?")) end = () => resolve(ends("run_2"));
      })) as unknown as typeof fetch;
    const shown = run({ message_session_id: "chs_1", status: "running" });
    const mounted = await page(shown, undefined, undefined, undefined, "#results");
    expect(mounted.text()).toContain("en cours");
    expect(mounted.text()).not.toContain("Réponse");
    expect(read).toEqual(["run_2"]);

    Object.assign(shown, { status: "success", final_message: "Trois courriels vous attendent." });
    end();
    await act(() => Bun.sleep(20));
    expect(mounted.text()).not.toContain("en cours");
    expect(mounted.text()).toContain("Réponse");
    expect(read).toEqual(["run_2", "run_2"]);
  });
});

describe("« Relancer » on a run someone else launched", () => {
  const theirs = (over: Partial<EnrichedRun> = {}) => run({ userId: "usr_other", ...over });

  it("is refused before the press to who may not read its input, and says why", async () => {
    // An end-user's run names no user.
    for (const shown of [theirs(), theirs(TURN), theirs({ userId: null, endUserId: "eu_1" })]) {
      const mounted = await page(shown, ["runs:read-all", "agents:run"]);
      expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
      expect(mounted.text()).toContain(
        "Ce run a été lancé par quelqu'un d'autre et vous n'avez pas accès à son entrée : vous ne pouvez pas le relancer. Lancez un nouveau run.",
      );
    }
  });

  it("stays open to who reads the agent", async () => {
    const mounted = await page(theirs(), ["runs:read-all", "agents:read", "agents:run"]);
    expect(rerun(mounted).hasAttribute("disabled")).toBe(false);
  });
});

describe("« Relancer » on a run with external tools", () => {
  it("is refused before the press, given the tools or results alone, and says why", async () => {
    const tools = [{ name: "ask_question", parameters: { type: "object" } }];
    for (const client_tools of [tools, []]) {
      for (const permissions of [undefined, ["runs:read", "agents:run"]]) {
        const mounted = await page(run({ client_tools }), permissions);
        expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
        expect(mounted.text()).toContain(
          "Ce run dépend d'outils externes : seul le service qui les fournit peut le relancer. Lancez un nouveau run.",
        );
      }
    }
  });
});

describe("the activity counted on a run's page", () => {
  it("takes the call of an external tool for no error, and its result for no call", async () => {
    const entries = [
      {
        role: "tool",
        parts: [
          { type: "tool_call_response", id: "c0", name: "ask", response: "Bleu", is_error: false },
        ],
      },
      {
        role: "assistant",
        parts: [{ type: "tool_call", id: "c1", name: "ask", arguments: {}, client: true }],
      },
    ].map((entry, id) => ({ id: String(id), turn_id: "run_2", kind: "message", ...entry }));
    const counted = async (status: EnrichedRun["status"]) =>
      (
        await page(run({ status }), undefined, undefined, entries as PublicTranscriptEntry[])
      ).text();
    expect(await counted("success")).toMatch(/Appels d’outils1.*Erreurs0/);
    expect(await counted("input_required")).toMatch(/Appels d’outils1.*Erreurs0/);
    expect(await counted("failed")).toMatch(/Appels d’outils1.*Erreurs1/);
  });
});

describe("the results of a run that called an external tool", () => {
  it("say what it ended on, a call or a question, unless it failed", async () => {
    const call = { type: "tool_call", id: "c1", name: "ask", arguments: {}, client: true };
    const entry = { id: "0", turn_id: "run_2", kind: "message", role: "assistant", parts: [call] };
    const results = async (status: EnrichedRun["status"]) => {
      const transcript = [entry] as PublicTranscriptEntry[];
      const shown = run({ status, file_counts: { input: 0, output: 0 } });
      return (await page(shown, undefined, undefined, transcript, "#results")).text();
    };
    expect(await results("success")).toContain("l’appel d’un outil externe");
    expect(await results("input_required")).toContain("Ce run s’est terminé sur une question");
    expect(await results("failed")).toContain("Ce run n’a produit aucun résultat");
  });
});

describe("opening a run", () => {
  let put: ReturnType<typeof spyOn>;
  beforeEach(() => {
    put = spyOn(client, "PUT");
  });
  afterEach(() => put.mockRestore());

  /** The writes opening the run sends; each one reads the run, and leaves `after` of it. */
  const reads = async (over: Partial<EnrichedRun>, after: Partial<EnrichedRun> = {}) => {
    const shown = run({ ...TURN, ...over });
    put.mockClear().mockImplementation(async () => {
      Object.assign(shown, after);
      return { data: {}, response: new Response() };
    });
    await page(shown);
    return (put.mock.calls as unknown as [string][]).map(([path]) => path);
  };
  const WRITE = "/api/runs/{id}/read";

  it("reads it, and the messages before it that are not", async () => {
    const conversation = makeConversation({ unread: true });
    expect(await reads({ unread: true })).toEqual([WRITE]);
    // The answer leaves a later message unread: it is not written again.
    expect(await reads({ unread: false, conversation })).toEqual([WRITE]);
    expect(await reads({ unread: false, conversation: makeConversation() })).toEqual([]);
    expect(await reads({ status: "running", unread: true, conversation })).toEqual([]);
  });

  it("reads the notice of a failed message that a later one read, once", async () => {
    const read = { unread: false, conversation: makeConversation() };
    for (const status of ["failed", "timeout"] as const) {
      expect(await reads({ status, ...read })).toEqual([WRITE]);
      const unread = { unread: true, conversation: makeConversation({ unread: true }) };
      expect(await reads({ status, ...unread }, read)).toEqual([WRITE]);
      // A task's notice is read with it.
      expect(await reads({ status, unread: false, conversation: null })).toEqual([]);
    }
    expect(await reads({ status: "cancelled", ...read })).toEqual([]);
  });
});

describe("« Relancer » on a run that continues another", () => {
  it("replays it by its id alone for who may not read its input: the server continues the same run", async () => {
    const mounted = await page(run(TURN), ["runs:read", "agents:run"]);
    await mounted.press("Relancer");
    expect(launches()).toEqual([{ version: "1.0.0", rerun_from: "run_2" }]);
  });

  it("is refused before the press once that run was deleted, and says why", async () => {
    const mounted = await page(run({ conversation_id: "run_1" }));
    expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
    expect(mounted.text()).toContain(
      "Le run que celui-ci poursuivait a été supprimé : il ne peut plus être relancé. Lancez un nouveau run.",
    );
  });

  it("is refused before the press to who may not read that run, whatever else would refuse it", async () => {
    // The server reads the run to continue before it compares versions.
    for (const [over, agent] of [
      [{}, {}],
      [{ version_ref: "draft" }, { home_writable: false }],
    ] as const) {
      const mounted = await page(run({ ...TURN, previous_run: null, ...over }), undefined, agent);
      expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
      expect(mounted.text()).toContain(
        "Ce run poursuit un run auquel vous n'avez pas accès : seul quelqu'un qui y a accès peut le relancer. Lancez un nouveau run.",
      );
    }
  });

  it("is refused before the press to who cannot edit the agent whose draft it ran", async () => {
    // The published version would be sent, which is not the one the previous run executed.
    for (const permissions of [undefined, ["runs:read", "agents:run"]]) {
      const mounted = await page(run({ ...TURN, version_ref: "draft" }), permissions, {
        home_writable: false,
      });
      expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
      expect(mounted.text()).toContain(
        "Ce run poursuit un run du brouillon de l'agent : seul quelqu'un qui peut modifier l'agent peut le relancer. Lancez un nouveau run.",
      );
    }
  });

  it("stays open on every other run", async () => {
    const draft = { version_ref: "draft" };
    for (const [shown, agent] of [
      [run(TURN), {}],
      [run(), {}],
      [run(TURN), { home_writable: false }],
      [run(draft), { home_writable: false }],
      [run({ ...TURN, ...draft }), {}],
      // One definition, that every run of it executes.
      [run({ ...TURN, ...draft }), { source: "system", home_writable: false }],
    ] as const) {
      const mounted = await page(shown, undefined, agent);
      expect(rerun(mounted).hasAttribute("disabled")).toBe(false);
    }
  });
});
