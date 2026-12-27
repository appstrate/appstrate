// SPDX-License-Identifier: Apache-2.0

/**
 * The Journal of a run's page, the thread of its exchange: what each part shows, what is read for it
 * and when, and what the page does while the exchange goes on.
 */

import { describe, expect, it } from "bun:test";
import { act } from "react";
import { CANCELLED_BY_USER, QUESTION_ABANDONED } from "@appstrate/core/run-status";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument, propsOf } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { paginatedRunsKeys, runKeys } = await import("../../lib/query-keys.ts");
const { makeConversation } = await import("../../test/run-fixture.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { message, runPage, said } = await import("../../test/run-page.tsx");
const { RunLaunchRecovery } = await import("../../components/run-launch-recovery.tsx");
const { ConfirmModal } = await import("../../components/confirm-modal.tsx");
const { RunModal } = await import("../../components/run-modal.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const { view, markedRead } = runPage(container);

const submit = (form: Parameters<typeof propsOf>[0]) =>
  act(async () =>
    (propsOf(form) as unknown as { onSubmit: (event: object) => void }).onSubmit({
      preventDefault() {},
    }),
  );

/** A task agent's run, given values and told nothing. */
const TASK: Partial<EnrichedRun> = { message_field: null, input: { sujet: "Les baleines" } };
const FORBIDDEN = new ApiError("forbidden", "no", 403);
const agentPage = (id: string) => `/o/acme/s/spc_a/agents/@acme/reporter/runs/${id}#journal`;

describe("the parts of a thread", () => {
  it("are the runs it continues, in order, then it, then the way to the next", async () => {
    const runs = [message(1, null, { tool_call_count: 3 }), message(2, 1), message(3, 2)];
    const page = await view(runs, { at: "run_2" });
    expect(page.said()).toMatch(
      /Question 1.*Run #1.*4,2.*3 outils.*0,0100.*Réponse 1.*Question 2.*Run #2.*Réponse 2.*Suite dans le run #3$/,
    );
    // The page's own run links nowhere.
    expect(page.hrefs()).toEqual([agentPage("run_1"), agentPage("run_3")]);
  });

  it("lead to every run that continues it, in order", async () => {
    const page = await view([message(1, null), message(2, 1), message(3, 1)], { at: "run_1" });
    expect(page.said()).toMatch(/Réponse 1.*Suite dans le run #2.*Suite dans le run #3$/);
    expect(page.hrefs()).toEqual([agentPage("run_2"), agentPage("run_3")]);
  });

  it("are the agent's alone for a run on its own, without its line nor what it was given", async () => {
    const page = await view([message(1, null, TASK)]);
    expect(page.said()).toMatch(/^Message de l’agentRéponse 1$/);
    expect(page.hrefs()).toEqual([]);
  });

  it("are read once near the screen only, and keep their run's line until then", async () => {
    const files = { file_counts: { input: 0, output: 1 } };
    const page = await view([message(1, null, files), message(2, 1), message(3, 2)], { near: [] });
    expect(page.reads.filter((read) => read !== "exchange")).toEqual([
      "run run_3",
      "transcript run_3",
    ]);
    expect(page.questions()).toEqual(["Question 3"]);
    expect(page.said()).toContain("Run #1");
    await page.comeNear("run_1");
    await page.settle();
    expect(page.reads).toContain("files run_1");
    expect(page.questions()).toEqual(["Question 1", "Question 3"]);
    expect(page.reads).not.toContain("run run_2");
  });

  it("count the tools called only when some were", async () => {
    const page = await view([message(1, null), message(2, 1, { tool_call_count: 1 })]);
    expect(page.said().match(/\d+ outils?/g)).toEqual(["1 outil"]);
  });

  it("start the agent's words and its settled work on the column's edge, without an icon", async () => {
    const call = { type: "tool_call", id: "c1", name: "crm__find", arguments: {} };
    const response = { type: "tool_call_response", id: "c1", response: "ok", is_error: false };
    const transcripts = {
      run_1: [
        said("J’ouvre le CRM"),
        { ...said("", "2"), parts: [call] },
        { ...said("", "3"), role: "tool", parts: [response] },
        said("Réponse 1", "4"),
      ],
    };
    const page = await view([message(1, null)], { transcripts });
    expect(page.said()).toMatch(
      /Message de l’agentJ’ouvre le CRM1 action.*Message de l’agentRéponse 1/,
    );
    const drawn = page.elements();
    const icons = drawn
      .slice(drawn.findIndex(({ tagName }) => tagName === "ARTICLE"))
      .flatMap(
        ({ attributes }) => attributes.get("class")?.match(/lucide-(?:bot|sparkles)\b/) ?? [],
      );
    expect(icons).toEqual([]);
  });

  it("fold what the platform wrote to the agent, on the page's own run alone", async () => {
    const told = [
      { ...said("Tu es un agent."), role: "system" },
      { ...said("## Launch", "2"), role: "user" },
      said("Fini.", "3"),
    ];
    const transcripts = { run_1: told, run_2: told };
    const page = await view([message(1, null), message(2, 1)], { transcripts });
    expect(page.said().match(/Instructions système|Message reçu par l’agent/g)).toEqual([
      "Instructions système",
      "Message reçu par l’agent",
    ]);
    expect(page.said()).not.toContain("## Launch");
    await page.press("Message reçu par l’agent");
    expect(page.said()).toContain("## Launch");
  });

  it("open one stream, for the run in progress, whose cost waits for its end", async () => {
    const conversation = makeConversation({ total: 3, active: 1, cost: 0.02 });
    const going = message(3, 2, { status: "running", cost: 0.07, conversation });
    const page = await view([message(1, null), message(2, 1), going]);
    expect(page.streams).toEqual(["run_3"]);
    expect(page.said()).not.toContain("0,0700");
    expect((await view([message(1, null), message(2, 1)])).streams).toEqual([]);
  });

  it("say a transcript that cannot be read, without hiding the others", async () => {
    const refused = () => {
      throw new ApiError("forbidden", "no", 403);
    };
    const page = await view([message(1, null), message(2, 1), message(3, 2)], {
      transcripts: { run_1: refused, run_2: [] },
    });
    expect(page.said()).toMatch(
      /Question 1.*Une erreur est survenue.*Réessayer.*Question 2.*Aucun transcript n’est conservé.*Réponse 3/,
    );
  });
});

describe("an exchange with branches", () => {
  const branches = () => [message(1, null), message(2, 1), message(3, 2), message(4, 1)];

  it("shows the branch of the page's run", async () => {
    expect((await view(branches())).questions()).toEqual(["Question 1", "Question 4"]);
    expect((await view(branches(), { at: "run_3" })).questions()).toEqual([
      "Question 1",
      "Question 2",
      "Question 3",
    ]);
  });

  it("opens the newest run of the version chosen in place of the page, what is read kept", async () => {
    const page = await view(branches());
    expect(page.said()).toMatch(/Question 4.*2 \/ 2/);
    const [first] = page.parts();
    await page.press("Branche précédente");
    await page.settle();
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
    expect(page.address()).toBe("REPLACE run_3#journal");
    expect(page.said()).toMatch(/Question 2.*1 \/ 2/);
    expect(page.parts()[0]).toBe(first);
    expect(page.reads.filter((read) => read === "transcript run_1")).toHaveLength(1);
    await page.press("Branche suivante");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_4#journal");
    expect(page.reads.filter((read) => read === "transcript run_4")).toHaveLength(1);
  });

  it("says where a run is missing, and why", async () => {
    const deleted = { previous_response_id: null, previous_run: null };
    const page = await view([message(1, null), message(3, 2, deleted)]);
    expect(page.said()).toMatch(/Question 1.*Run supprimé.*Question 3/);
    const unread = await view([message(3, 2, { previous_run: null })]);
    expect(unread.said()).toMatch(/Run que vous ne pouvez pas lire.*Question 3/);
  });

  it("shows the run alone and says so when the others cannot be read", async () => {
    const page = await view([message(1, null), message(2, 1)], { exchange: "failed" });
    expect(page.said()).toMatch(/n’ont pas pu être chargés.*Réessayer.*Réponse 2/);
    expect(page.said()).not.toMatch(/ne pouvez pas lire|supprimé/);
    expect(page.questions()).toEqual(["Question 2"]);
  });
});

describe("the person's side", () => {
  const asked = async (over: Partial<EnrichedRun>, permissions?: string[]) =>
    (await view([message(1, null, over)], permissions && { permissions })).said();

  it("is the message, whatever its type, and none of the other values", async () => {
    const said = await asked({ input: { message: "Bonjour", tone: "formel" } });
    expect(said).toContain("Bonjour");
    expect(said).not.toContain("formel");
    expect(await asked({ input: { message: 12 } })).toMatch(/^12/);
    expect(
      await asked({ message_field: "tone", input: { message: "Bonjour", tone: true } }),
    ).toMatch(/^true/);
    expect(await asked({ message_field: null, input: { message: "Bonjour" } })).not.toContain(
      "Bonjour",
    );
  });

  it("is an inline run's prompt, or said to be kept no longer", async () => {
    const inline = { ...TASK, package_ephemeral: true, packageId: "@inline/x" };
    const said = await asked({ ...inline, inline_prompt: "Donne la météo" });
    expect(said).toContain("Donne la météo");
    expect(said).not.toContain("baleines");
    expect(await asked({ ...inline, inline_prompt: null })).toContain("n’est plus conservé");
  });

  it("is said not to be shown to the reader's role, once", async () => {
    const over = { input: null };
    const withheld = await view([message(1, null, over), message(2, 1, over)], {
      permissions: ["runs:read"],
    });
    expect(withheld.said()).toMatch(/Indisponible.*Réponse 1.*Réponse 2/);
    // The same refusal holds for every message: the first one says it.
    expect(withheld.said().match(/Indisponible/g)).toHaveLength(1);
    expect(await asked({ ...TASK, input: null }, ["runs:read"])).not.toContain("Indisponible");
  });

  it("leaves the results of the application's tools to open the answer", async () => {
    const response = { type: "tool_call_response", id: "c0", name: "ask", response: "Bleu" };
    const result = { ...said("", "0"), role: "tool", parts: [{ ...response, is_error: false }] };
    const transcripts = { run_1: [result, said("Va pour le bleu")] };
    const page = await view([message(1, null, { ...TASK, client_tools: [] })], { transcripts });
    expect(page.said()).toMatch(/ask.*Va pour le bleu/);
  });

  it("says in which run the result of an external tool came back", async () => {
    const call = { type: "tool_call", id: "c1", name: "ask", arguments: {}, client: true };
    const transcripts = { run_1: [{ ...said(""), parts: [call] }] };
    const answered = [message(1, null), message(2, 1, { client_tools: [] })];
    expect((await view(answered, { transcripts })).said()).toContain("Résultat reçu au run #2");
    expect((await view([message(1, null)], { transcripts })).said()).toContain("Attendu de");
  });
});

describe("what a run came to", () => {
  it("shows the files given with the message and those published with the answer", async () => {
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
    expect(page.said()).toMatch(/notes\.md.*Question 1.*Réponse 1.*rapport\.md/);
    expect(page.names()).toContain("Ouvrir: rapport.md");
    const refused = await view([run], { files, permissions: ["runs:read", "agents:read"] });
    expect(refused.reads).not.toContain("files run_1");
    expect(refused.said()).not.toContain("rapport.md");
    expect(refused.said()).toContain("Indisponible");
    // A task agent's are on its overview.
    const task = await view([{ ...run, ...TASK }], { files });
    expect(task.said()).toMatch(/^Message de l’agentRéponse 1.*rapport\.md/);
  });

  it("shows the files of a message in the order they were given", async () => {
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
    expect((await view([run], { files })).said()).toMatch(/a\.md.*b\.md.*Lis/);
  });

  it("shows a structured output, as the Results tab does", async () => {
    const page = await view([message(1, null, { result: { output: { total_ttc: 42 } } })]);
    expect(page.said()).toMatch(/Réponse 1.*42/);
    expect(page.names()).toContain("Voir le JSON");
  });

  it("says why it failed, or that it was stopped, under what was done", async () => {
    const failed = await view([message(1, null, { status: "failed", error: "Quota épuisé" })]);
    expect(failed.said()).toMatch(/Réponse 1.*échoué.*Quota épuisé/);
    const stopped = await view([message(1, null, { status: "cancelled", error: "x" })]);
    expect(stopped.said()).toMatch(/Réponse 1.*Annulé par l'utilisateur/);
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
      (await view([failed], { transcripts: { run_1: transcript } })).said();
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
  it("reads the run shown once it is over, once", async () => {
    const messages = [message(1, null), message(2, 1, { status: "running" })];
    const page = await view(messages);
    expect(markedRead()).toEqual([]);
    const conversation = makeConversation({ total: 2, unread: true });
    await page.moves(() =>
      Object.assign(messages[1]!, { status: "success", unread: true, conversation }),
    );
    await page.moves(() => {});
    expect(markedRead()).toEqual(["run_2"]);
  });
});

describe("what is read again as a run ends", () => {
  it("is the page's own run, never those above it, which ended", async () => {
    const messages = [message(1, null), message(2, 1), message(3, 2, { status: "running" })];
    const page = await view(messages);
    page.reads.length = 0;
    await page.moves(() => Object.assign(messages[2]!, { status: "success" }));
    expect(page.reads.filter((read) => read.startsWith("run "))).toEqual(["run run_3"]);
  });

  it("is the one that waits, until it is answered", async () => {
    const waits = asking({ question: question({ can_answer: true }) }, 1, null);
    const messages = [waits, message(2, 1)];
    const page = await view(messages);
    for (const again of [1, 0]) {
      page.reads.length = 0;
      await page.moves(() => Object.assign(waits, settled));
      expect(page.reads.filter((read) => read === "run run_1")).toHaveLength(again);
    }
  });
});

describe("where a thread opens", () => {
  it("is its own space in « Tous les espaces », a run it continues unreadable or not", async () => {
    const page = await view([message(2, 1, { previous_run: null })], { space: "all" });
    expect(page.questions()).toEqual(["Question 2"]);
    expect(page.reads).not.toContain("run run_1");
  });

  it("is the chat for a chat message: its run alone, and the way there", async () => {
    const chat = { message_session_id: "chs_1", message_field: null };
    const page = await view([message(1, null, chat), message(2, 1, chat)]);
    expect(page.reads).not.toContain("exchange");
    expect(page.parts()).toHaveLength(1);
    // Nothing is said of the one it continues, nor of itself but what its page's head says.
    expect(page.said()).toBe("Message de l’agentRéponse 2");
    expect(page.hrefs()).toContain("/o/acme/s/all/chat/chs_1");
  });
});

const ASKED = [{ question: "Quel format ?", choices: [{ label: "PDF" }, { label: "Word" }] }];
const question = (over: object = {}) => ({
  asked: { call_id: "c1", questions: ASKED },
  awaiting: "user",
  can_answer: false,
  can_abandon: false,
  ...over,
});
/** Run `n`, which asks. */
const asking = (over: object = {}, n = 1, after: number | null = null) =>
  message(n, after, {
    status: "input_required",
    question: question(),
    ...over,
  } as Partial<EnrichedRun>);
/** The transcript of a run that asks, then of the one its answer opens. */
const ASKS = [
  said("Je m’en occupe."),
  {
    ...said("", "2"),
    parts: [
      {
        type: "tool_call",
        id: "c1",
        name: "ask_user",
        arguments: { questions: ASKED },
        question: true,
      },
    ],
  },
];
const answered = (response: object) => ({
  ...said(""),
  role: "tool",
  parts: [{ type: "tool_call_response", id: "c1", name: "ask_user", response, is_error: false }],
});
const ANSWERS = [answered({ answers: [{ choices: ["PDF"] }] }), said("Réponse 2", "2")];
const settled = {
  answered: true,
  answered_by_run_id: "run_2",
  question: question({ awaiting: null }),
};

describe("a question", () => {
  it("is drawn where it is asked, with its answer and who gave it, said nowhere else", async () => {
    const page = await view([asking(settled), message(2, 1, { input: null })], {
      transcripts: { run_1: ASKS, run_2: ANSWERS },
    });
    expect(page.said()).toMatch(
      /Je m’en occupe\..*L’agent a posé une question.*Quel format \?PDFPar Alice.*Run #2.*Réponse 2/,
    );
    expect(page.said().match(/PDF/g)).toHaveLength(1);
    expect(page.said().match(/Quel format/g)).toHaveLength(1);
  });

  it("tells its answer on the page of the run that asked too", async () => {
    const page = await view([asking(settled), message(2, 1, { input: null })], {
      at: "run_1",
      transcripts: { run_1: ASKS, run_2: ANSWERS },
    });
    expect(page.said()).toMatch(/Quel format \?PDFPar Alice.*Suite dans le run #2$/);
  });

  it("answered by a message, leaves the message to the person's side", async () => {
    const page = await view([asking(settled), message(2, 1)], {
      transcripts: { run_1: ASKS, run_2: [answered({ in_message: true }), said("Bien.", "2")] },
    });
    expect(page.said()).toMatch(/Quel format \?.*Répondu par un message.*Question 2.*Run #2.*Bien/);
  });

  it("whose run is not there leaves its answer to open the next", async () => {
    const deleted = { previous_response_id: null, previous_run: null, input: null };
    const page = await view([message(2, 1, deleted)], { transcripts: { run_2: ANSWERS } });
    expect(page.said()).toMatch(/Run supprimé.*PDF.*Par Alice.*Réponse 2/);
  });

  it("does not take for its answer the one another question was given, after a gap", async () => {
    const deleted = { previous_response_id: null, previous_run: null, input: null };
    const page = await view(
      [asking({ ...settled, answered_by_run_id: null }), message(3, 2, deleted)],
      {
        transcripts: { run_1: ASKS, run_3: ANSWERS },
      },
    );
    expect(page.said()).toMatch(/Quel format \?PDFWord.*Run supprimé.*PDFPar Alice.*Réponse 2/);
  });

  it("answered by a run its reader is not told of, says so in place of the answer", async () => {
    const unknown = { ...settled, answered_by_run_id: null };
    const transcripts = { run_1: ASKS };
    const elsewhere = await view([asking(unknown)], { transcripts });
    expect(elsewhere.said()).toMatch(
      /Quel format \?.*Répondu dans un run que vous ne pouvez pas lire$/,
    );
    // Only the chat answers the assistant.
    const assistant = await view([asking({ ...unknown, of_assistant: true })], { transcripts });
    expect(assistant.said()).toMatch(
      /Quel format \?.*Répondu dans une conversation avec l’assistant$/,
    );
  });

  it("gives who is expected the form, and tells anyone else who that is", async () => {
    const transcripts = { run_1: ASKS };
    const expected = await view([asking({ question: question({ can_answer: true }) })], {
      transcripts,
    });
    expect(expected.names().filter((name) => name === "Répondre")).toHaveLength(1);
    expect(expected.names()).toContain("Passer");
    expect(expected.said()).toContain("N’y répondez jamais par un mot de passe");
    const other = await view([asking({ userId: "usr_other" })], { transcripts });
    expect(other.said()).toContain("C’est à Alice d’y répondre.");
    expect(other.names()).not.toContain("Répondre");
    expect(other.names()).not.toContain("Abandonner");
  });

  it("is reached from another tab by « Répondre », on its card", async () => {
    const page = await view([asking({ question: question({ can_answer: true }) })], {
      transcripts: { run_1: ASKS },
      rest: "",
    });
    expect(page.names().filter((name) => name === "Répondre")).toHaveLength(1);
    expect(page.said()).toBe("");
    await page.press("Répondre");
    await page.settle();
    expect(page.address()).toBe("PUSH run_1#journal");
    expect(page.said()).toContain("Quel format ?");
    expect(page.names().filter((name) => name === "Répondre")).toHaveLength(1);
  });

  it("is reached by « Répondre » from a search too, which is cleared", async () => {
    const page = await view([asking({ question: question({ can_answer: true }) })], {
      transcripts: { run_1: ASKS },
      rest: "?journalFilter=errors#journal",
    });
    const replies = () => page.names().filter((name) => name === "Répondre");
    const narrowed = () =>
      page.elements().some((at) => at.attributes.get("data-testid") === "matching-lines");
    // The head's, over the one of the card out of sight.
    expect(replies()).toHaveLength(2);
    await page.press("Répondre");
    await page.settle();
    expect([narrowed(), replies().length]).toEqual([false, 1]);
    await page.type("format");
    expect([narrowed(), replies().length]).toEqual([true, 2]);
    await page.press("Répondre");
    await page.settle();
    expect([narrowed(), replies().length]).toEqual([false, 1]);
  });

  it("is led to anew by each « Répondre », and by none once it is settled", async () => {
    const runs = [asking({ question: question({ can_answer: true }) })];
    const page = await view(runs, {
      transcripts: { run_1: ASKS, run_2: [ANSWERS[0]] },
      rest: "",
      post: () => {
        const next = message(2, 1, { input: null });
        Object.assign(runs[0]!, settled);
        runs.push(next);
        return structuredClone({ ...next, warnings: [] });
      },
    });
    await page.press("Répondre");
    await page.settle();
    let focused = 0;
    const card = page.elements().find((at) => at.attributes.get("data-testid") === "run-question")!;
    Object.assign(card, { focus: () => (focused += 1) });
    await page.type("format");
    await page.press("Répondre");
    expect(focused).toBe(1);

    await page.press("Passer");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_2#journal");
    await page.follow("Run #1");
    await page.settle();
    expect(page.elements().includes(card)).toBe(true);
    expect(focused).toBe(1);
  });

  it("keeps what is being written with its version, and says it unsent once settled elsewhere", async () => {
    const free = { asked: { call_id: "c1", questions: [{ question: "Quel nom ?" }] } };
    const waits = asking({ question: question({ ...free, can_answer: true }) }, 2, 1);
    const other = message(3, 1);
    const page = await view([message(1, null), waits, other], { at: "run_2" });
    const UNSENT = "n’a pas été envoyé";
    const areas = () => page.elements().filter(({ tagName }) => tagName === "TEXTAREA");
    await page.type("factures.pdf", areas()[0]);
    await page.press("Branche suivante");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_3#journal");
    expect(page.said()).not.toContain(UNSENT);
    await page.press("Branche précédente");
    await page.settle();
    expect(areas().map((area) => (propsOf(area) as unknown as { value: string }).value)).toEqual([
      "factures.pdf",
    ]);

    await page.moves(() =>
      Object.assign(waits, {
        ...settled,
        answered_by_run_id: "run_4",
        question: question({ ...free, awaiting: null }),
      }),
    );
    expect(page.said()).toContain(UNSENT);
    expect(page.said()).toContain("factures.pdf");
  });

  it("abandoned, is left as asked: no call was cut short", async () => {
    const labels = async (error: string) => {
      const run = asking({ status: "cancelled", question: null, error });
      const page = await view([run], { transcripts: { run_1: ASKS } });
      expect(page.said()).toContain("Quel format ?");
      return page.elements().map((at) => at.attributes.get("aria-label"));
    };
    expect(await labels(CANCELLED_BY_USER)).not.toContain("Appel interrompu, sans réponse");
    expect(await labels(QUESTION_ABANDONED)).not.toContain("Appel interrompu, sans réponse");
  });

  it("refused by the platform, is a call that failed, not a question", async () => {
    const [words, call] = ASKS;
    const content = [{ type: "text", text: "Too many questions" }];
    const refused = {
      type: "tool_call_response",
      id: "c1",
      response: { content },
      is_error: true,
    };
    const refusal = { ...said("", "3"), role: "tool", parts: [refused] };
    const page = await view([message(1, null)], {
      transcripts: { run_1: [words, call, refusal, said("Je choisis.", "4")] },
    });
    expect(page.elements().some((at) => at.attributes.get("data-testid") === "run-question")).toBe(
      false,
    );
    expect(page.said()).toContain("Je choisis.");
  });
});

describe("going to another run of the exchange by its link", () => {
  const free = { asked: { call_id: "c1", questions: [{ question: "Quel nom ?" }] } };
  const runs = () => [
    message(1, null),
    asking({ question: question({ ...free, can_answer: true }) }, 2, 1),
    message(3, 1),
  ];
  const drafts = (page: Awaited<ReturnType<typeof view>>) =>
    page
      .elements()
      .filter(({ tagName }) => tagName === "TEXTAREA")
      .map((area) => (propsOf(area) as unknown as { value: string }).value);

  it.each(["spc_a", "all"] as const)(
    "keeps the page (%s): its parts, what was read, what is being written",
    async (space) => {
      const page = await view(runs(), { at: "run_2", space, near: [] });
      const opening = page.waits();
      await page.type(
        "factures.pdf",
        page.elements().find((at) => at.tagName === "TEXTAREA"),
      );
      const [first] = page.parts();

      await page.follow("Run #1");
      expect(page.parts()[0] === first).toBe(true);
      await page.settle();
      expect(page.address()).toBe("PUSH run_1#journal");
      expect(page.parts()).toHaveLength(1);

      await page.follow("Suite dans le run #3");
      expect(page.parts()[0] === first).toBe(true);
      await page.settle();
      expect(page.address()).toBe("PUSH run_3#journal");
      expect(page.said()).toMatch(/Réponse 1.*Réponse 3/);
      expect(page.parts()[0] === first).toBe(true);

      await page.press("Branche précédente");
      await page.settle();
      expect(drafts(page)).toEqual(["factures.pdf"]);
      expect(page.waits()).toBe(opening);
      expect(page.reads.filter((read) => read === "transcript run_1")).toHaveLength(1);
      expect(page.reads.filter((read) => read === "exchange")).toHaveLength(1);
    },
  );

  it("ends on the page's own refusal when it cannot be read", async () => {
    const page = await view(runs(), { at: "run_1", unread: { run_3: FORBIDDEN } });
    await page.follow("Suite dans le run #3");
    await page.settle();
    expect(page.address()).toBe("PUSH run_3#journal");
    expect(page.parts()).toEqual([]);
    expect(page.text()).toContain("Élément introuvable ou inaccessible.");
  });
});

/** The runs list the reader came from, which holds `rows`. */
const listed = (page: Awaited<ReturnType<typeof view>>, ...rows: EnrichedRun[]) => {
  const key = [...paginatedRunsKeys.inSpace("org_1", "spc_a"), "a list"];
  page.queryClient.setQueryData(key, {
    pages: [{ object: "list", data: rows, total: rows.length, hasMore: false }],
    pageParams: [0],
  });
  return () => page.queryClient.getQueryState(key)!.isInvalidated;
};

describe("a run on screen", () => {
  it("stands until the one gone to is read, a list's row of it included", async () => {
    const page = await view([message(1, null), message(2, 1)], { at: "run_1" });
    listed(page, message(2, 1));
    const before = page.said();
    await page.follow("Suite dans le run #2");
    expect(page.said()).toBe(before);
    await page.settle();
    expect(page.said()).toMatch(/Réponse 1.*Réponse 2/);
  });

  it.each(["spc_a", "all"] as const)(
    "outlives a read that fails (%s), with what is being written, never one that is refused",
    async (space) => {
      const unread: Record<string, Error> = {};
      const waits = asking({ question: question({ can_answer: true }) });
      const page = await view([waits], { space, unread, transcripts: { run_1: ASKS } });
      const area = () => page.elements().find(({ tagName }) => tagName === "TEXTAREA")!;
      await page.type("En A4", area());
      for (const failure of [new ApiError("internal_error", "no", 502), new TypeError("network")]) {
        await page.moves(() => void (unread.run_1 = failure));
        expect((propsOf(area()) as unknown as { value: string }).value).toBe("En A4");
      }
      await page.moves(() => void (unread.run_1 = FORBIDDEN));
      expect(page.parts().length).toBe(0);
      expect(page.text()).toContain("Élément introuvable ou inaccessible.");
    },
  );
});

describe("what the page holds of the run shown", () => {
  const permissions = ["runs:read", "agents:read", "agents:run"];

  it("leaves with it: a message refused is not said under another branch", async () => {
    const page = await view([message(1, null), message(2, 1), message(3, 1)], {
      permissions,
      post: () => {
        throw new ApiError("rate_limited", "no", 429);
      },
    });
    const box = () => page.elements().find(({ tagName }) => tagName === "TEXTAREA");
    await page.type("Et là ?", box());
    await submit(page.elements().find(({ tagName }) => tagName === "FORM")!);
    await page.settle();
    expect(page.text()).toContain("Trop de requêtes");
    await page.press("Branche précédente");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_2#journal");
    expect(page.text()).not.toContain("Trop de requêtes");
    expect((propsOf(box()!) as unknown as { value: string }).value).toBe("Et là ?");
  });

  it("leaves with it: the connections a re-run asked for, and how its results were shown", async () => {
    const output = { result: { output: { total_ttc: 42 } } };
    const task = { ...TASK, ...output };
    const page = await view([message(1, null, task), message(2, 1, task)], {
      permissions,
      post: () => {
        throw new ApiError("missing_integration_connection", "no", 409);
      },
    });
    const refused = () =>
      page.propsOf(RunLaunchRecovery).some(({ launcher }) => launcher.refusal !== null);
    const results = (id: string) => agentPage(id).replace("#journal", "#results");
    await page.go(results("run_2"));
    await page.settle();
    await page.press("Voir le JSON");
    await page.press("Relancer");
    await page.settle();
    expect(page.propsOf(RunModal).map(({ open }) => open)).toEqual([true]);
    await act(async () => page.propsOf(RunModal)[0]!.onSubmit({}));
    await page.settle();
    expect(refused()).toBe(true);
    await page.go(results("run_1"));
    await page.settle();
    expect(page.names()).toContain("Voir le JSON");
    expect(refused()).toBe(false);
    expect(page.propsOf(RunModal).map(({ open }) => open)).toEqual([false]);
  });

  it("is told of each file the next run publishes, however many the one before had", async () => {
    const published = (id: string) => ({
      id,
      turn_id: "t",
      kind: "step",
      type: "file_published",
      level: "info",
      data: { name: `${id}.md` },
    });
    const files = { file_counts: { input: 0, output: 2 } };
    const next = message(2, 1, { status: "running" });
    const page = await view([message(1, null, files), next], {
      at: "run_1",
      transcripts: { run_1: [published("1"), published("2")], run_2: [said("Je cherche")] },
      stream: () =>
        new Response(`event: entry\ndata: ${JSON.stringify(published("9"))}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        }),
    });
    // As a launch leaves it.
    page.queryClient.setQueryData(runKeys.detail("org_1", "spc_a", "run_2"), next);
    await page.follow("Suite dans le run #2");
    await page.settle();
    expect(page.said()).toContain("9.md");
    // Read again for the file.
    expect(page.reads.filter((read) => read === "run run_2")).toHaveLength(1);
  });
});

describe("going on from the Journal", () => {
  it.each(["spc_a", "all"] as const)(
    "takes an answer to its run (%s): the parts on screen stay, none is read again",
    async (space) => {
      const runs = [asking({ question: question({ can_answer: true }) })];
      const next = message(2, 1, { input: null, status: "running" });
      const page = await view(runs, {
        space,
        transcripts: { run_1: ASKS, run_2: [ANSWERS[0]] },
        post: () => {
          Object.assign(runs[0]!, settled);
          runs.push(next);
          return structuredClone({ ...next, warnings: [] });
        },
      });
      const [part] = page.parts();
      const opening = page.waits();
      const before = page.reads.length;
      await page.press("Passer");
      expect(page.skeletons()).toBe(0);
      expect(await page.settle()).toBe(0);
      expect(page.address()).toBe("REPLACE run_2#journal");
      expect(page.parts()).toHaveLength(2);
      expect(page.parts()[0]).toBe(part);
      expect(page.waits()).toBe(opening);
      expect(page.reads.filter((read) => read === "transcript run_1")).toHaveLength(1);
      // Its detail says who answered.
      expect(page.reads.slice(before).filter((read) => read === "run run_1")).toHaveLength(1);
      expect(page.said()).toMatch(/Quel format \?.*Run #2/);
    },
  );

  it("sends a message from its box, which stays while the run goes", async () => {
    const runs = [message(1, null)];
    const sent: unknown[] = [];
    const page = await view(runs, {
      permissions: ["runs:read", "agents:read", "agents:run"],
      post: (path, { body }) => {
        sent.push([path, body]);
        const next = message(2, 1, { status: "running" });
        runs.push(next);
        return { ...structuredClone(next), warnings: [] };
      },
    });
    const box = () => page.elements().find(({ tagName }) => tagName === "TEXTAREA");
    const [part] = page.parts();
    const field = box();
    await page.type("Question 2", field);
    const form = page.elements().find(({ tagName }) => tagName === "FORM")!;
    await submit(form);
    expect(await page.settle()).toBe(0);
    expect(sent).toMatchObject([
      [
        "/api/agents/{scope}/{name}/run",
        { input: { message: "Question 2" }, previous_response_id: "run_1" },
      ],
    ]);
    expect(page.address()).toBe("REPLACE run_2#journal");
    expect(page.questions()).toEqual(["Question 1", "Question 2"]);
    expect(page.parts()[0]).toBe(part);
    expect(box()).toBe(field);
    expect((propsOf(box()!) as unknown as { value: string }).value).toBe("");
    expect(page.queryClient.getQueryData(runKeys.detail("org_1", "spc_a", "run_2"))).toBeDefined();
  });

  it("has no box where a message cannot follow", async () => {
    const permissions = ["runs:read", "agents:read", "agents:run"];
    const boxed = async (runs: EnrichedRun[], shown: Parameters<typeof view>[1] = {}) =>
      (await view(runs, { permissions, ...shown }))
        .elements()
        .some((at) => at.attributes.get("data-testid") === "exchange-message");
    expect(await boxed([message(1, null)])).toBe(true);
    const elsewhere: [EnrichedRun[], Parameters<typeof view>[1]?][] = [
      [[message(1, null, TASK)]],
      [[message(1, null, { userId: "usr_other" })]],
      [[message(1, null), message(2, 1)], { at: "run_1" }],
      [[asking()]],
      [[message(1, null)], { permissions: ["runs:read", "agents:read"] }],
      [[message(1, null, { input: { message: 12 } })], { message: "number" }],
    ];
    for (const [runs, shown] of elsewhere) expect(await boxed(runs, shown)).toBe(false);
  });
});

describe("a question settled from here", () => {
  const UNSENT = "n’a pas été envoyé";
  const questions = [{ question: "Quel nom ?" }];
  const free = { asked: { call_id: "c1", questions } };
  const call = { type: "tool_call", id: "c1", name: "ask_user", question: true };
  const asks = { ...said(""), parts: [{ ...call, arguments: { questions } }] };
  /** The page once its reader wrote a name; the server answers what `settle` does, else fails. */
  const written = async (settle: (run: EnrichedRun, sent: number) => unknown, failure: Error) => {
    const run = asking({ question: question({ ...free, can_answer: true, can_abandon: true }) });
    const posted: unknown[] = [];
    const page = await view([run], {
      transcripts: { run_1: [asks] },
      post: (_, { body }) => {
        const answer = settle(run, posted.push(body));
        if (answer) return answer;
        throw failure;
      },
    });
    const area = () => page.elements().find(({ tagName }) => tagName === "TEXTAREA")!;
    const reply = async () => {
      await submit(page.elements().find(({ tagName }) => tagName === "FORM")!);
      await page.settle();
    };
    const abandon = async () => {
      await page.press("Abandonner");
      const confirm = page.propsOf(ConfirmModal).find(({ open }) => open)!;
      await act(async () => confirm.onConfirm());
      await page.settle();
    };
    await page.type("factures.pdf", area());
    return { ...page, area, reply, abandon, posted, run };
  };
  const over = { answered: false, status: "cancelled", question: null, error: QUESTION_ABANDONED };
  const kept = { ...settled, question: question({ ...free, awaiting: null }) };
  const LOST = new TypeError("network");

  it("is not said unsent when it was taken and nothing came back", async () => {
    for (const failure of [LOST, new ApiError("bad_gateway", "no", 502)]) {
      const answered = await written((run) => void Object.assign(run, kept), failure);
      await answered.reply();
      expect(answered.names()).not.toContain("Passer");
      expect(answered.said()).toContain("factures.pdf");
      expect(answered.said()).not.toContain(UNSENT);

      const skipped = await written((run) => void Object.assign(run, kept), failure);
      await skipped.press("Passer");
      await skipped.settle();
      expect(skipped.said()).toContain("Passé, sans réponse.");
      expect(skipped.said()).not.toContain(UNSENT);

      const abandoned = await written((run) => void Object.assign(run, over), failure);
      await abandoned.abandon();
      expect(abandoned.names()).not.toContain("Passer");
      expect(abandoned.said()).toContain("Quel nom ?");
      expect(abandoned.said()).not.toContain(UNSENT);
    }
  });

  it("is said unsent when it was refused", async () => {
    const refusal = new ApiError("run_already_answered", "no", 409);
    const page = await written((run) => void Object.assign(run, kept), refusal);
    await page.reply();
    expect(page.names()).not.toContain("Passer");
    expect(page.said()).toContain(UNSENT);
  });

  it("keeps its form, to send again or write anew, when nothing took it", async () => {
    const page = await written(() => {}, LOST);
    await page.reply();
    expect(page.elements().some((at) => at.attributes.get("role") === "alert")).toBe(true);
    await page.reply();
    expect(page.posted).toHaveLength(2);
    // Written since, it never left.
    await page.type("octobre.pdf", page.area());
    await page.moves(() => void Object.assign(page.run, kept));
    expect(page.said()).toContain(UNSENT);
  });

  it("is not drawn answered by a reply that was lost before it was abandoned", async () => {
    const page = await written((run, sent) => sent === 2 && Object.assign(run, over), LOST);
    await page.reply();
    await page.abandon();
    expect(page.names()).not.toContain("Passer");
    expect(page.said()).toContain("Quel nom ?");
    expect(page.said()).not.toContain("factures.pdf");
  });

  it("has the runs lists read again when they are next opened", async () => {
    for (const press of ["Passer", "Abandonner"]) {
      const runs = [asking({ question: question({ can_answer: true, can_abandon: true }) })];
      const page = await view(runs, {
        transcripts: { run_1: ASKS },
        post: () => ({ ...message(2, 1, { input: null }), warnings: [] }),
      });
      const stale = listed(page, ...runs);
      await page.press(press);
      if (press === "Abandonner") {
        await act(async () =>
          page
            .propsOf(ConfirmModal)
            .find(({ open }) => open)!
            .onConfirm(),
        );
      }
      await page.settle();
      expect(stale()).toBe(true);
    }
  });
});
