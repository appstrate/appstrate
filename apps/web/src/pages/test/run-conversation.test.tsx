// SPDX-License-Identifier: Apache-2.0

/**
 * A run conversation's page: what each message shows, what is read for it and when, and what the
 * page does while the conversation goes on. Mounted for real over a fake API.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { CANCELLED_BY_USER, QUESTION_ABANDONED } from "@appstrate/core/run-status";
import type { EnrichedRun } from "@appstrate/shared-types";
import { Route, Routes, useLocation, useNavigationType } from "react-router";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import { installPlainDocument, propsOf } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { HeaderSlotOutlet, ShellFrameProvider } =
  await import("../../components/shell-header-slots.tsx");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { runConversationRest, studioPath } = await import("../../lib/addresses.ts");
const { runConversationKeys, runKeys } = await import("../../lib/query-keys.ts");
const { authStore } = await import("../../stores/auth-store.ts");
const { mountNode, nameOf } = await import("../../test/mount-node.tsx");
const { continuing, makeConversation, makeRun, makeSubRuns } =
  await import("../../test/run-fixture.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { RunConversationPage } = await import("../run-conversation.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const MEMBER = ["runs:read", "agents:read", "files:read"];

/** Message `n`, which opens the conversation, or continues `after`. */
const message = (n: number, after: number | null, over: Partial<EnrichedRun> = {}): EnrichedRun =>
  makeRun({
    id: `run_${n}`,
    runNumber: n,
    spaceId: "spc_a",
    runOrigin: "platform",
    root_run_id: null,
    agent_name: "reporter",
    input: { message: `Question ${n}` },
    file_counts: { input: 0, output: 0 },
    tool_call_count: 0,
    cost: 0.01,
    unread: false,
    ...(after === null
      ? { previous_response_id: null, previous_run: null, conversation_id: null }
      : continuing({ id: `run_${after}`, runNumber: after })),
    ...(after === null ? {} : { conversation_id: "run_1" }),
    ...over,
  });

const said = (text: string) => ({
  id: "1",
  turn_id: "t",
  kind: "message",
  role: "assistant",
  parts: [{ type: "text", content: text }],
});
const list = (data: unknown[]) => ({ object: "list", data, total: data.length, hasMore: false });

/** What the observed elements come near the screen by, by message. */
const watched = new Map<string, () => void>();
class FakeIntersectionObserver {
  private ids: string[] = [];
  constructor(private readonly report: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(el: { getAttribute: (name: string) => string | null }) {
    const id = el.getAttribute("id")!.replace("message-", "");
    this.ids.push(id);
    watched.set(id, () => this.report([{ isIntersecting: true }]));
  }
  disconnect() {
    for (const id of this.ids) watched.delete(id);
  }
}

let put: ReturnType<typeof spyOn>;
let leave = () => {};
/** The streams opened, by run. */
let streams: string[] = [];
const slugs = orgSlugStore.getState();
const auth = authStore.getState();
const real = { fetch: globalThis.fetch, observer: globalThis.IntersectionObserver };
beforeAll(() => {
  orgSlugStore.setState({ ids: { acme: "org_1" } });
  authStore.setState({ user: { id: "usr_me", email: "me@acme.test", emailVerified: true } });
  globalThis.IntersectionObserver = FakeIntersectionObserver as never;
});
afterAll(() => {
  orgSlugStore.setState(slugs, true);
  authStore.setState(auth, true);
  globalThis.IntersectionObserver = real.observer;
});
beforeEach(() => {
  streams = [];
  // Every stream stays open, silent.
  globalThis.fetch = ((url: string) => {
    streams.push(new URL(url, "http://localhost").searchParams.get("runId") ?? url);
    return new Promise(() => {});
  }) as unknown as typeof fetch;
  put = spyOn(client, "PUT").mockImplementation((async () => ({
    data: {},
    response: new Response(),
  })) as never);
});
afterEach(() => {
  leave();
  leave = () => {};
  put.mockRestore();
  globalThis.fetch = real.fetch;
});

interface Shown {
  permissions?: string[];
  /** The message the address names. */
  named?: string;
  space?: "spc_a" | "spc_b" | "all";
  /** By run; a function answers instead (a failure). */
  transcripts?: Record<string, unknown[] | (() => unknown)>;
  files?: unknown[];
  /** The messages near the screen as the page opens; all of them by default. */
  near?: readonly string[];
}

/** The page of `messages`, given oldest first, answered. */
async function view(messages: EnrichedRun[], shown: Shown = {}) {
  leave();
  const { permissions = MEMBER, named, space = "spc_a", transcripts = {}, files = [] } = shown;
  const reads: string[] = [];
  const get = spyOn(client, "GET").mockImplementation((async (
    path: string,
    { params }: { params: { path?: { id?: string }; query?: Record<string, unknown> } },
  ) => {
    const id = params.path?.id ?? "";
    const answer = () => {
      if (path === "/api/orgs/{orgId}/runs" && params.query?.conversation_id) {
        const fields = String(params.query.fields).split(",");
        return list(
          [...messages]
            .reverse()
            .map((row) =>
              Object.fromEntries(Object.entries(row).filter(([name]) => fields.includes(name))),
            ),
        );
      }
      if (path === "/api/runs/{id}") {
        reads.push(`run ${id}`);
        const found = messages.find((row) => row.id === id);
        if (!found) throw new ApiError("not_found", "gone", 404);
        return structuredClone(found);
      }
      if (path === "/api/runs/{id}/transcript") {
        reads.push(`transcript ${id}`);
        const held = transcripts[id] ?? [said(`Réponse ${id.slice(4)}`)];
        return typeof held === "function" ? held() : list(held);
      }
      if (path === "/api/files") {
        reads.push(`files ${params.query?.runId}`);
        return list(files);
      }
      return list([]);
    };
    return { data: answer(), response: new Response() };
  }) as never);

  let address = "";
  function Address() {
    const { search } = useLocation();
    address = `${useNavigationType()} ${search}`;
    return null;
  }
  const mounted = await mountNode(
    container(),
    <TooltipProvider>
      <ShellFrameProvider>
        <HeaderSlotOutlet slot="lead" />
        <Address />
        <Routes>
          <Route
            path="/o/:org/s/:space/runs/conversations/:conversationId"
            element={<RunConversationPage />}
          />
        </Routes>
      </ShellFrameProvider>
    </TooltipProvider>,
    [testSpace("spc_a", permissions), testSpace("spc_b", permissions)],
    studioPath({ org: "acme", space }, runConversationRest("run_1", named)),
  );
  leave = () => {
    mounted.unmount();
    get.mockRestore();
  };
  const settle = async () => {
    for (let turn = 0, idle = 0; idle < 5 && turn < 500; turn += 1) {
      await act(() => Bun.sleep(1));
      if (!shown.near && watched.size > 0) await comeNear(...watched.keys());
      idle = mounted.queryClient.isFetching() ? 0 : idle + 1;
    }
  };
  const comeNear = async (...ids: string[]) => {
    await act(async () => {
      for (const id of ids) watched.get(id)?.();
    });
  };
  await settle();
  if (shown.near) await comeNear(...shown.near);
  await settle();
  return {
    ...mounted,
    reads,
    settle,
    comeNear,
    address: () => address,
    /** Changes what the API answers, and says it did as a run's event does. */
    moves: async (change: () => void) => {
      change();
      await act(async () => {
        await mounted.queryClient.invalidateQueries({ queryKey: runConversationKeys.all });
        await mounted.queryClient.invalidateQueries({ queryKey: runKeys.all });
      });
      await settle();
    },
    links: () => mounted.elements().filter(({ tagName }) => tagName === "A"),
    /** The questions on the page, in order. */
    questions: () => mounted.text().match(/Question \d/g) ?? [],
  };
}

describe("the messages of a conversation", () => {
  it("are drawn in order, each with its answer, its run's figures and the way to its page", async () => {
    const page = await view([message(1, null, { tool_call_count: 3 }), message(2, 1)]);
    expect(page.text()).toMatch(
      /Question 1.*succès.*Run #1.*4,2.*3 outils.*0,0100.*Réponse 1.*Question 2.*Run #2.*Réponse 2/,
    );
    expect(page.links().map((link) => link.attributes.get("href"))).toContain(
      "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2",
    );
  });

  it("are read once near the screen only, and keep their run's line until then", async () => {
    const files = { file_counts: { input: 0, output: 1 } };
    const page = await view([message(1, null, files), message(2, 1), message(3, 2)], {
      near: ["run_3"],
    });
    expect(new Set(page.reads)).toEqual(new Set(["run run_3", "transcript run_3"]));
    expect(page.questions()).toEqual(["Question 3"]);
    expect(page.text()).toContain("Run #1");
    await page.comeNear("run_1");
    await page.settle();
    expect(page.reads).toContain("files run_1");
    expect(page.questions()).toEqual(["Question 1", "Question 3"]);
    expect(page.reads).not.toContain("run run_2");
  });

  it("count the tools called only when some were", async () => {
    const page = await view([message(1, null), message(2, 1, { tool_call_count: 1 })]);
    expect(page.text().match(/\d+ outils?/g)).toEqual(["1 outil"]);
  });

  it("start the agent's words and its settled work on the column's edge, without an icon", async () => {
    const call = { type: "tool_call", id: "c1", name: "crm__find", arguments: {} };
    const response = { type: "tool_call_response", id: "c1", response: "ok" };
    const transcripts = {
      run_1: [
        { ...said("J’ouvre le CRM"), id: "1" },
        { ...said(""), id: "2", parts: [call] },
        { ...said(""), id: "3", role: "tool", parts: [{ ...response, is_error: false }] },
        { ...said("Réponse 1"), id: "4" },
      ],
    };
    const page = await view([message(1, null)], { transcripts });
    expect(page.text()).toMatch(
      /Message de l’agentJ’ouvre le CRM1 action.*Message de l’agentRéponse 1/,
    );
    // The page's head draws the agent's own icon.
    const drawn = page.elements();
    const icons = drawn
      .slice(drawn.findIndex(({ tagName }) => tagName === "ARTICLE"))
      .flatMap(
        ({ attributes }) => attributes.get("class")?.match(/lucide-(?:bot|sparkles)\b/) ?? [],
      );
    expect(icons).toEqual([]);
  });

  it("open one stream, for the one in progress, whose cost waits for its end", async () => {
    const conversation = makeConversation({ total: 3, active: 1, cost: 0.02 });
    const going = message(3, 2, { status: "running", cost: 0.07, conversation });
    const page = await view([message(1, null), message(2, 1), going]);
    expect(streams).toEqual(["run_3"]);
    expect(page.text()).not.toContain("0,0700");
    streams = [];
    await view([message(1, null), message(2, 1)]);
    expect(streams).toEqual([]);
  });

  it("say a transcript that cannot be read, without hiding the others", async () => {
    const refused = () => {
      throw new ApiError("forbidden", "no", 403);
    };
    const page = await view([message(1, null), message(2, 1), message(3, 2)], {
      transcripts: { run_1: refused, run_2: [] },
    });
    expect(page.text()).toMatch(
      /Question 1.*n’a pas pu être lu.*Réessayer.*Question 2.*Aucun transcript n’est conservé.*Réponse 3/,
    );
  });
});

describe("the head of a conversation", () => {
  it("names the last message's agent, counts the messages and gives the cost of the whole", async () => {
    const sub_runs = makeSubRuns({ cost: 0.02 });
    const conversation = makeConversation({ cost: 0.04 });
    const page = await view([
      message(1, null, { conversation, sub_runs }),
      message(2, 1, { conversation, agent_name: "analyste" }),
    ]);
    // The first message's own cost and its sub-runs'; the whole counts once a sub-run that is a message.
    expect(page.text()).toMatch(/^analyste2 messages·0,0400.*Question 1.*0,0300.*Question 2/);
  });

  it("opens without the agent, deleted: its recorded name, and no way to a run's page", async () => {
    const page = await view([message(1, null, { packageId: null })]);
    expect(page.text()).toMatch(/^reporter1 message/);
    expect(page.text()).toContain("Run #1");
    expect(page.links()).toEqual([]);
  });
});

describe("a conversation with branches", () => {
  const branches = () => [message(1, null), message(2, 1), message(3, 2), message(4, 1)];

  it("opens on the branch of the message named, else on the latest one's", async () => {
    expect((await view(branches())).questions()).toEqual(["Question 1", "Question 4"]);
    expect((await view(branches(), { named: "run_2" })).questions()).toEqual([
      "Question 1",
      "Question 2",
      "Question 3",
    ]);
    expect((await view(branches(), { named: "run_9" })).questions()).toEqual([
      "Question 1",
      "Question 4",
    ]);
  });

  it("switches at the fork, the address following without a step in the history", async () => {
    const page = await view(branches());
    expect(page.text()).toContain("2 / 2");
    await page.press("Branche précédente");
    await page.settle();
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(page.address()).toBe("REPLACE ?message=run_2");
    expect(page.text()).toContain("1 / 2");
  });

  it("adds what continues the last message shown, and only a choice for an earlier one", async () => {
    const messages = [message(1, null), message(2, 1)];
    const page = await view(messages);
    await page.moves(() => messages.push(message(3, 2)));
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(page.text()).not.toContain("/ 2");
    await page.moves(() => messages.push(message(4, 1)));
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(page.text()).toContain("1 / 2");
  });

  it("says where a message is missing, and why", async () => {
    const deleted = { previous_response_id: null, previous_run: null };
    const page = await view([message(1, null), message(3, 2, deleted)]);
    expect(page.text()).toMatch(/Question 1.*Message supprimé.*Question 3/);
    const unread = await view([message(3, 2, { previous_run: null })]);
    expect(unread.text()).toMatch(/Message que vous ne pouvez pas lire.*Question 3/);
  });
});

describe("what was asked", () => {
  const asked = async (over: Partial<EnrichedRun>, shown: Shown = {}) =>
    (await view([message(1, null, over)], shown)).text();

  it("is the message, the one value, or each value under its field's name", async () => {
    expect(await asked({ input: { message: "Bonjour", tone: "formel" } })).not.toContain("formel");
    const one = await asked({ input: { sujet_principal: "Les baleines" } });
    expect(one).toContain("Les baleines");
    expect(one).not.toContain("Sujet principal");
    expect(await asked({ input: { sujet_principal: "Les baleines", langue: "fr" } })).toMatch(
      /Sujet principalLes baleines.*Languefr/,
    );
  });

  it("is an inline run's prompt then its input, or said to be kept no longer", async () => {
    const inline = { package_ephemeral: true, packageId: "@inline/x", input: { ville: "Lyon" } };
    expect(await asked({ ...inline, inline_prompt: "Donne la météo" })).toMatch(
      /Donne la météo.*Lyon/,
    );
    expect(await asked({ ...inline, inline_prompt: null })).toContain(
      "Ce qui a été demandé n’est plus conservé",
    );
  });

  it("is said not to have been recorded, or not to be shown to the reader's role", async () => {
    expect(await asked({ input: null })).toContain("Aucun message n’a été enregistré");
    const over = { input: null };
    const withheld = await view([message(1, null, over), message(2, 1, over)], {
      permissions: ["runs:read"],
    });
    expect(withheld.text()).not.toContain("Aucun message n’a été enregistré");
    expect(withheld.text()).toMatch(/Indisponible.*Réponse 1.*Réponse 2/);
    // The same refusal holds for every message: the first one says it.
    expect(withheld.text().match(/Indisponible/g)).toHaveLength(1);
  });

  it("announces the earlier messages an application sent, whatever the field beside them", async () => {
    const history = [{ role: "user", text: "Avant" }];
    const text = await asked({ input: { sujet: "Les baleines", history } });
    expect(text).toMatch(/Les baleines.*L’application a envoyé des messages antérieurs/);
    expect(text).not.toContain("Avant");
  });

  it("leaves the results of the application's tools to open the answer", async () => {
    const result = {
      ...said(""),
      id: "0",
      role: "tool",
      parts: [
        { type: "tool_call_response", id: "c0", name: "ask", response: "Bleu", is_error: false },
      ],
    };
    const transcripts = { run_1: [result, said("Va pour le bleu")] };
    const alone = { client_tools: [], input: null } as Partial<EnrichedRun>;
    const text = await asked(alone, { transcripts });
    expect(text).toMatch(/ask.*Va pour le bleu/);
    expect(text).not.toContain("Aucun message");
    expect(await asked({ client_tools: [] }, { transcripts })).toMatch(/Question 1.*ask/);
    expect(await asked(alone, { transcripts, permissions: ["runs:read"] })).toMatch(
      /Indisponible.*ask.*Va pour le bleu/,
    );
  });

  it("says in which message the result of an external tool came back", async () => {
    const call = { type: "tool_call", id: "c1", name: "ask", arguments: {}, client: true };
    const transcripts = { run_1: [{ ...said(""), parts: [call] }] };
    const answered = [message(1, null), message(2, 1, { client_tools: [] })];
    expect((await view(answered, { transcripts })).text()).toContain("Résultat reçu au run #2");
    expect((await view([message(1, null)], { transcripts })).text()).toContain("Attendu de");
  });
});

describe("what a message came to", () => {
  it("shows the files given with the question and those published with the answer", async () => {
    const files = [
      fileFixture({ id: "file_in", name: "notes.md", purpose: "user_upload", runId: null }),
      fileFixture({
        id: "file_out",
        name: "rapport.md",
        purpose: "agent_output",
        runId: "run_1",
        capabilities: { metadata: true, download: true, preview: true, keep: true, delete: true },
      }),
    ];
    const run = message(1, null, { file_counts: { input: 1, output: 1 } });
    const page = await view([run], { files });
    expect(page.text()).toMatch(/notes\.md.*Question 1.*Réponse 1.*rapport\.md/);
    expect(page.buttons().map(nameOf)).toContain("Ouvrir: rapport.md");
    const refused = await view([run], { files, permissions: ["runs:read", "agents:read"] });
    expect(refused.reads).not.toContain("files run_1");
    expect(refused.text()).not.toContain("rapport.md");
    expect(refused.text()).toContain("Indisponible");
  });

  it("shows the files of a question in the order they were given", async () => {
    // As the API lists them: the latest first.
    const files = ["b", "a"].map((name) =>
      fileFixture({
        id: `file_0000000${name}`,
        name: `${name}.md`,
        purpose: "user_upload",
        runId: null,
      }),
    );
    const input = {
      message: "Lis",
      files: ["a", "b"].map((name) => `appfile://file_0000000${name}`),
    };
    const run = message(1, null, { input, file_counts: { input: 2, output: 0 } });
    expect((await view([run], { files })).text()).toMatch(/a\.md.*b\.md.*Lis/);
  });

  it("shows a structured output, as the Results tab does", async () => {
    const page = await view([message(1, null, { result: { output: { total_ttc: 42 } } })]);
    expect(page.text()).toMatch(/Réponse 1.*42/);
    expect(page.buttons().map(nameOf)).toContain("Voir le JSON");
  });

  it("says why it failed, or that it was stopped, under what was done", async () => {
    const failed = await view([message(1, null, { status: "failed", error: "Quota épuisé" })]);
    expect(failed.text()).toMatch(/Réponse 1.*échoué.*Quota épuisé/);
    const stopped = await view([message(1, null, { status: "cancelled", error: "x" })]);
    expect(stopped.text()).toMatch(/Réponse 1.*Annulé par l'utilisateur/);
  });

  it("says a failure once, whether or not its transcript closes on it", async () => {
    const step = (id: string, text: string) => ({
      id,
      turn_id: "t",
      kind: "step",
      type: "error",
      level: "error",
      data: { message: text },
    });
    const failed = message(1, null, { status: "failed", error: "Quota épuisé" });
    const text = async (transcript: unknown[]) =>
      (await view([failed], { transcripts: { run_1: transcript } })).text();
    const both = await text([
      step("0", "Outil perdu"),
      said("Je reprends"),
      step("2", "Quota épuisé"),
    ]);
    expect(both).toMatch(/Outil perdu.*Je reprends.*Quota épuisé/);
    expect(both.match(/Quota épuisé/g)).toHaveLength(1);
    // Nothing was done before it: its transcript is not said to be missing either.
    const alone = await text([step("1", "Quota épuisé")]);
    expect(alone.match(/Quota épuisé/g)).toHaveLength(1);
    expect(alone).not.toContain("Aucun transcript");
  });
});

describe("the read state", () => {
  const written = () =>
    (put.mock.calls as unknown as [string, { params: { path: { id: string } } }][]).map(
      ([path, { params }]) => `${path} ${params.path.id}`,
    );

  it("reads the last message shown once it is over, and the one that then arrives, once each", async () => {
    const messages = [
      message(1, null),
      message(2, 1, { unread: true }),
      message(3, 1, { unread: true }),
    ];
    const page = await view(messages, { named: "run_2" });
    const first = "/api/runs/{id}/read run_2";
    expect(written()).toEqual([first]);
    const unread = makeConversation({ total: 4, unread: true });
    await page.moves(() => {
      Object.assign(messages[1]!, { unread: false });
      messages.push(message(4, 2, { status: "running" }));
    });
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 4"]);
    expect(written()).toEqual([first]);
    for (const row of messages) row.conversation = unread;
    Object.assign(messages[3]!, { status: "success", unread: true });
    // The runs are read again before the conversation's list is.
    await act(() => page.queryClient.invalidateQueries({ queryKey: runKeys.all }));
    await page.settle();
    await page.moves(() => {});
    expect(written()).toEqual([first, "/api/runs/{id}/read run_4"]);
  });
});

describe("where a conversation opens", () => {
  it("is its own space, named, in « Tous les espaces », its opening run unreadable or not", async () => {
    const page = await view([message(2, 1, { previous_run: null })], { space: "all" });
    expect(page.questions()).toEqual(["Question 2"]);
    expect(page.text()).toMatch(/^reporterA?Atelier·1 message/);
    expect(page.reads).not.toContain("run run_1");
  });

  it("is nowhere else: another space, or no message to read, answers as a missing run", async () => {
    for (const [messages, space] of [
      [[message(1, null)], "spc_b"],
      [[], "spc_a"],
    ] as const) {
      const page = await view([...messages], { space });
      expect(page.text()).toBe(
        "Élément introuvable ou inaccessible.Il a peut-être été supprimé, ou vous n'y avez pas accès dans cet espace.",
      );
      expect(page.reads).toEqual([]);
    }
  });
});

describe("a question between two messages", () => {
  const ASKED = [{ question: "Quel format ?", choices: [{ label: "PDF" }, { label: "Word" }] }];
  const question = (over: object = {}) => ({
    asked: { call_id: "c1", questions: ASKED },
    awaiting: "user",
    can_answer: false,
    can_abandon: false,
    ...over,
  });
  const asking = (over: object = {}) =>
    message(1, null, {
      status: "input_required",
      userId: "usr_me",
      question: question(),
      ...over,
    } as Partial<EnrichedRun>);
  const answered = (response: object) => ({
    ...said(""),
    role: "tool",
    parts: [{ type: "tool_call_response", id: "c1", name: "ask_user", response, is_error: false }],
  });

  it("is followed by its answer and who gave it, in place of the message there is none of", async () => {
    const first = asking({
      answered: true,
      answered_by_run_id: "run_2",
      question: question({ awaiting: null }),
    });
    const next = message(2, 1, { input: null });
    const response = { answers: [{ choices: ["PDF"] }] };
    const page = await view([first, next], {
      transcripts: { run_2: [answered(response), { ...said("Réponse 2"), id: "2" }] },
    });
    expect(page.text()).toMatch(/question posée.*Quel format \?PDFPar Alice.*Run #2.*Réponse 2/);
    expect(page.text()).not.toContain("Aucun message n’a été enregistré");
    expect(page.text().match(/PDF/g)).toHaveLength(1);
  });

  it("ends the page on what its reader may do: the form for who is expected, nobody else", async () => {
    const expected = await view([asking({ question: question({ can_answer: true }) })]);
    expect(expected.names()).toEqual(expect.arrayContaining(["Répondre", "Passer"]));
    expect(expected.text()).toContain("N’y répondez jamais par un mot de passe");
    const other = await view([asking({ userId: "usr_other" })]);
    expect(other.text()).toContain("En attente de la réponse de Alice");
    expect(other.names()).not.toContain("Répondre");
    expect(other.names()).not.toContain("Abandonner");
  });

  it("keeps what is being written with its version, and says it unsent once settled elsewhere", async () => {
    const free = { asked: { call_id: "c1", questions: [{ question: "Quel nom ?" }] } };
    const waits = message(2, 1, {
      status: "input_required",
      userId: "usr_me",
      question: question({ ...free, can_answer: true }),
    } as Partial<EnrichedRun>);
    const other = message(3, 1);
    const page = await view([message(1, null), waits, other], { named: "run_2" });
    const UNSENT = "n’a pas été envoyé";
    const written = () =>
      page
        .elements()
        .filter(({ tagName }) => tagName === "TEXTAREA")
        .map((area) => (propsOf(area) as unknown as { value: string }).value);
    await page.type(
      "factures.pdf",
      page.elements().find((at) => at.tagName === "TEXTAREA"),
    );
    await page.press("Branche suivante");
    await page.settle();
    expect(page.address()).toContain("run_3");
    expect(page.text()).not.toContain(UNSENT);
    await page.press("Branche précédente");
    await page.settle();
    expect(written()).toEqual(["factures.pdf"]);

    await page.moves(() =>
      Object.assign(waits, {
        answered: true,
        answered_by_run_id: "run_4",
        question: question({ ...free, awaiting: null }),
      }),
    );
    expect(page.text()).toContain(UNSENT);
    expect(page.text()).toContain("factures.pdf");
  });

  it("abandoned, is left as asked: no call was cut short", async () => {
    const call = { type: "tool_call", id: "c1", name: "ask_user", arguments: { questions: ASKED } };
    const transcripts = { run_1: [{ ...said(""), parts: [{ ...call, question: true }] }] };
    const labels = async (error: string) => {
      const page = await view([asking({ status: "cancelled", question: null, error })], {
        transcripts,
      });
      return page.elements().map((at) => at.attributes.get("aria-label"));
    };
    expect(await labels(CANCELLED_BY_USER)).toContain("Appel interrompu, sans réponse");
    expect(await labels(QUESTION_ABANDONED)).not.toContain("Appel interrompu, sans réponse");
  });

  it("at rest, ends on the conversation that launched the run, for its author alone", async () => {
    const launched = { origin_chat_session_id: "chs_1", message_session_id: null };
    const hrefs = async (userId: string) =>
      (await view([message(1, null, { ...launched, userId })]))
        .links()
        .map((link) => link.attributes.get("href"));
    expect(await hrefs("usr_me")).toContainEqual(expect.stringContaining("/chat/chs_1"));
    expect(await hrefs("usr_other")).not.toContainEqual(expect.stringContaining("/chat/chs_1"));
  });
});
