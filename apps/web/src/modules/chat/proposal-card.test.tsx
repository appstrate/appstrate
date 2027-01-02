// SPDX-License-Identifier: Apache-2.0

/** The card of a change the assistant proposed, in every state, over a fake API. */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { AssistantProposal } from "../../hooks/use-assistant.ts";

const container = installPlainDocument();
installSpaStorage({ __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] } });

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { changedItems, changedLines } = await import("../../lib/assistant-proposal.ts");
const { viewAsStore } = await import("../../stores/view-as-store.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { ProposalCard } = await import("./proposal-card.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "agents", "settings"]);

type Changes = AssistantProposal["changes"];
const GMAIL = {
  id: "@acme/gmail",
  display_name: "Gmail",
  tools: [
    { name: "search", writes: false },
    { name: "send", writes: true },
  ],
  api_access: null,
  accounts: [{ id: "con_1", label: "pro@example.test", account_id: null }],
};
const EVERY_CHANGE = [
  { kind: "instructions", before: "Sois bref.\nEn français.", after: "Sois bref.\nEn anglais." },
  { kind: "skill", action: "add", id: "@acme/veille", display_name: "Veille" },
  {
    kind: "model",
    before: { id: null, label: null, generation: null },
    after: { id: "m_1", label: "Sonnet 5.5", generation: { reasoning_level: "high" } },
  },
  {
    kind: "integration",
    id: "@acme/gmail",
    before: { ...GMAIL, tools: GMAIL.tools.slice(0, 1) },
    after: GMAIL,
  },
  {
    kind: "schedule",
    id: null,
    before: null,
    after: {
      name: "Point du matin",
      request: "Résume mes courriels",
      cron_expression: "0 8 * * *",
      timezone: "Europe/Paris",
      enabled: true,
    },
    run: { model: { id: "m_1", label: "Sonnet 5.5" }, integrations: [GMAIL] },
  },
  { kind: "memory", before: true, after: false },
] as Changes;

const proposal = (over: Partial<AssistantProposal> = {}): AssistantProposal => ({
  object: "assistant_proposal",
  id: "prp_1",
  status: "open",
  reason: "Pour vos matins",
  changes: EVERY_CHANGE.slice(5),
  required_permissions: [],
  chat_session_id: "chs_1",
  runId: "run_1",
  createdAt: "2026-12-26T08:00:00Z",
  decided_at: null,
  ...over,
});

const PROPOSAL = "/api/orgs/{orgId}/assistant/proposals/{id}";
/** What the server holds, or refuses with. */
let stored: AssistantProposal | Error;
/** What an answer gets. */
let answer: AssistantProposal | Error;
const reads: string[] = [];
const { mount, unmount, spies } = inAcme(container);
let post: ReturnType<typeof spyOn>;
const give = (value: AssistantProposal | Error) => {
  if (value instanceof Error) throw value;
  return { data: value, response: new Response() };
};
const refused = (status: number, code: string) => new ApiError(code, code, status);

beforeEach(() => {
  stored = proposal();
  reads.length = 0;
  post = spyOn(client, "POST").mockImplementation((async () => give(answer)) as never);
  spies.push(
    post,
    spyOn(client, "GET").mockImplementation((async (path: string) => {
      reads.push(path);
      return path === PROPOSAL ? give(stored) : { data: { data: [] }, response: new Response() };
    }) as never),
  );
});

const CHAT = ["chat:write", "chat:read", "mcp:read"];
const OWNER = [...CHAT, "agents:run", "integrations:connect", "schedules:write"];
async function open(permissions = OWNER) {
  const mine = { ...testSpace("spc_me", permissions, "Mon espace"), personal: true };
  const drawn = await mount(<ProposalCard proposalId="prp_1" />, [mine]);
  const status = () =>
    drawn
      .elements()
      .find((node) => node.attributes.has("data-status"))
      ?.attributes.get("data-status");
  /** Each button, and whether it can be pressed. */
  const usable = () =>
    Object.fromEntries(
      drawn.buttons().map((button) => [button.textContent, !button.attributes.has("disabled")]),
    );
  return { ...drawn, status, usable };
}

describe("the card of a proposed change", () => {
  it("shows the reason and every kind of change, as the platform stored them", async () => {
    stored = proposal({ changes: EVERY_CHANGE });
    const card = await open();
    const text = card.text();
    for (const said of [
      "Pour vos matins",
      "En anglais.",
      "Ajouter la compétence « Veille »",
      "Sonnet 5.5",
      "Modifier l’intégration « Gmail »",
      "send (peut modifier)",
      "pro@example.test",
      "Créer la planification « Point du matin »",
      "MessageRésume mes courriels",
      "(Europe/Paris)",
      "Il n’aura pas accès à Appstrate",
      "Désactiver la mémoire",
    ]) {
      expect(text).toContain(said);
    }
    expect(text).toMatch(/En français\./);
    expect(card.names()).toEqual(["Appliquer", "Refuser"]);
    expect(reads.filter((path) => path === PROPOSAL)).toHaveLength(1);
  });

  it("lists an integration's accounts and tools once, again where the scheduled run's differ", async () => {
    const count = (text: string, said: string) => text.split(said).length - 1;
    const [integration, schedule] = EVERY_CHANGE.slice(3, 5) as [Changes[number], Changes[number]];
    const AGENDA = { ...GMAIL, id: "@acme/agenda", display_name: "Agenda", tools: [] };
    const runGets = (...integrations: object[]) =>
      ({
        ...schedule,
        run: { model: { id: "m_1", label: "Sonnet 5.5" }, integrations },
      }) as Changes[number];

    stored = proposal({ changes: [integration, runGets(GMAIL, AGENDA)] });
    const once = (await open()).text();
    expect(once).toContain("Il n’aura pas accès à Appstrate");
    expect(count(once, "Gmail")).toBe(2);
    expect(count(once, "send (peut modifier)")).toBe(1);
    // Gmail's in its own change, Agenda's under the run.
    expect(count(once, "pro@example.test")).toBe(2);
    unmount();

    const reading = { ...GMAIL, tools: GMAIL.tools.slice(0, 1) };
    stored = proposal({ changes: [integration, runGets(reading)] });
    expect(count((await open()).text(), "pro@example.test")).toBe(2);
  });

  it("says that an integration is switched on, and that schedules get one added", async () => {
    const [change] = EVERY_CHANGE.slice(3, 4) as [Changes[number]];
    const said = async (over: object) => {
      stored = proposal({ changes: [{ ...change, ...over }] as Changes });
      const text = (await open()).text();
      unmount();
      return [
        "sera activée dans votre espace",
        "Les planifications de votre assistant y auront accès",
      ].map((line) => text.includes(line));
    };
    expect(await said({ before: null, switches_on: true })).toEqual([true, true]);
    expect(await said({ before: null })).toEqual([false, true]);
    expect(await said({ switches_on: true })).toEqual([true, false]);
    expect(await said({ after: null })).toEqual([false, false]);
  });

  it("writes a temperature as the reader's language does", async () => {
    const side = (temperature: number) => ({ id: null, label: null, generation: { temperature } });
    stored = proposal({
      changes: [{ kind: "model", before: side(0.2), after: side(0.75) }] as Changes,
    });
    const text = (await open()).text();
    expect(text).toContain("0,20,75");
    expect(text).not.toContain("0.2");
  });

  it("is applied by its button, then stays as it was, out of use", async () => {
    answer = proposal({ status: "applied" });
    const card = await open();
    const before = card.text();
    expect(card.usable()).toEqual({ Appliquer: true, Refuser: true });
    const page = ["get", "/api/orgs/{orgId}/assistant", { params: { path: { orgId: "org_1" } } }];
    card.queryClient.setQueryData(page, {});
    await card.press("Appliquer");
    // My assistant shows it too.
    expect(card.queryClient.getQueryState(page)!.isInvalidated).toBe(true);
    expect(post.mock.calls.map(([path]: unknown[]) => path)).toEqual([`${PROPOSAL}/accept`]);
    expect(card.status()).toBe("applied");
    expect(card.usable()).toEqual({ Appliquer: false, Refuser: false });
    // Its badge is all that was added.
    expect(card.text().replace("Appliquée", "")).toBe(before);
  });

  it("is refused by its button", async () => {
    answer = proposal({ status: "refused" });
    const card = await open();
    await card.press("Refuser");
    expect(post.mock.calls.map(([path]: unknown[]) => path)).toEqual([`${PROPOSAL}/refuse`]);
    expect(card.text()).toContain("Refusée");
    expect(card.usable()).toEqual({ Appliquer: false, Refuser: false });
    expect(card.text()).not.toContain("autre onglet");
  });

  it("says that nothing was applied when a setting changed meanwhile", async () => {
    answer = proposal({ status: "out_of_date" });
    const card = await open();
    await card.press("Appliquer");
    expect(card.text()).toContain("Périmée");
    expect(card.text()).toContain("rien n’a été appliqué");
    expect(card.usable()).toEqual({ Appliquer: false, Refuser: false });
  });

  it("says that another tab answered first, and shows that answer", async () => {
    answer = proposal({ status: "refused" });
    const card = await open();
    await card.press("Appliquer");
    expect(card.text()).toContain("Refusée");
    expect(card.text()).toContain("Vous aviez déjà répondu dans un autre onglet.");
  });

  it("stays open and answerable when the answer fails", async () => {
    answer = refused(403, "forbidden");
    const card = await open();
    await card.press("Appliquer");
    expect(card.status()).toBe("open");
    expect(card.usable()).toEqual({ Appliquer: true, Refuser: true });
  });

  it("shows one answered before whole, as the click left it", async () => {
    stored = proposal({ status: "applied", required_permissions: ["schedules:write"] });
    // Their role changed since: nothing is said of what it would allow now.
    const card = await open(CHAT);
    expect(card.text()).toBe(
      "Modification proposéeAppliquéePour vos matinsDésactiver la mémoireAppliquerRefuser",
    );
    expect(card.usable()).toEqual({ Appliquer: false, Refuser: false });
  });

  it("lets a role that may not apply it refuse it, and says why", async () => {
    stored = proposal({ required_permissions: ["agents:run", "schedules:write"] });
    const card = await open([...CHAT, "agents:run"]);
    expect(card.usable()).toEqual({ Refuser: true });
    const before = card.text();
    expect(before).toMatch(/Votre rôle|Indisponible/);
    answer = { ...stored, status: "refused" };
    await card.press("Refuser");
    expect(card.usable()).toEqual({ Refuser: false });
    expect(card.text().replace("Refusée", "")).toBe(before);
  });

  it("reads nothing for a role that only rereads its conversations, and says so", async () => {
    const card = await open(["chat:read", "mcp:read"]);
    expect(card.text()).toMatch(/Votre rôle|Indisponible/);
    expect(card.names()).toEqual([]);
    expect(reads).not.toContain(PROPOSAL);
  });

  it("reads nothing during a role preview, and says so", async () => {
    viewAsStore.setState({ persona: { orgId: "org_1", orgRole: "member", space: null } });
    try {
      const card = await open();
      expect(card.text()).toContain("masquée pendant l’aperçu d’un rôle");
      expect(reads).not.toContain(PROPOSAL);
    } finally {
      unmount();
      viewAsStore.setState({ persona: null });
    }
  });

  it("offers to read it again after an error, not once it is gone", async () => {
    stored = refused(500, "internal_error");
    const card = await open();
    expect(card.names()).toEqual(["Réessayer"]);
    stored = proposal();
    await card.press("Réessayer");
    expect(card.status()).toBe("open");
    unmount();
    stored = refused(404, "not_found");
    expect((await open()).text()).toBe("Cette proposition n’existe plus.");
  });
});

describe("what a card works out", () => {
  it("marks the lines between what both texts share", () => {
    const states = (before: string, after: string) =>
      changedLines(before, after).map(({ state, text }) => `${state[0]} ${text}`);
    expect(states("a\nb\nc", "a\nB\nc")).toEqual(["s a", "r b", "a B", "s c"]);
    expect(states("a", "a\na")).toEqual(["s a", "a a"]);
    expect(states("", "a")).toEqual(["a a"]);
    expect(states("a", "")).toEqual(["r a"]);
    expect(states("a", "a")).toEqual(["s a"]);
    // What did not change between two changes is neither struck nor added again.
    expect(states("a\nb\nc\nd", "A\nb\nc\nD")).toEqual(["r a", "a A", "s b", "s c", "r d", "a D"]);
  });

  it("shows a long text rewritten whole as replaced, without comparing it", () => {
    const text = (word: string) => Array.from({ length: 1_500 }, (_, i) => `${word} ${i}`);
    const lines = changedLines(text("a").join("\n"), text("b").join("\n"));
    expect(lines.map(({ text }) => text)).toEqual([...text("a"), ...text("b")]);
  });

  it("marks what only one list holds, and nothing without a list to compare", () => {
    expect(changedItems(["x", "y"], ["y", "z"])).toEqual([
      { state: "removed", text: "x" },
      { state: "same", text: "y" },
      { state: "added", text: "z" },
    ]);
    expect(changedItems(null, ["z"])).toEqual([{ state: "same", text: "z" }]);
  });
});
